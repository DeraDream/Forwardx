#!/usr/bin/env bash
# ForwardX enrollment bootstrap. Does not contain or install forwarding runtimes.
set +x
set -euo pipefail
command -v python3 >/dev/null || { echo '自动接入需要系统 python3，请先安装。' >&2; exit 1; }
export FORWARDX_ENROLLMENT_PANEL_URL="${PANEL_URL:-${PANEL_URL_DEFAULT:-}}"
python3 - "$@" <<'FORWARDX_ENROLLMENT_PY'
import fcntl
import hashlib
import ipaddress
import json
import os
import re
import secrets
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request


def fail(message):
    raise RuntimeError(message)


def validate_panel(value):
    value = value.rstrip('/')
    if any(ord(char) <= 32 or ord(char) > 126 or char in '\"\\\\' for char in value):
        fail('面板地址不能包含空白、控制字符、引号或反斜杠。')
    url = urllib.parse.urlsplit(value)
    if url.scheme not in ('https', 'http') or not url.hostname or url.username or url.password or url.query or url.fragment:
        fail('面板地址必须是无认证信息、查询参数和片段的 HTTPS URL。')
    local = url.hostname == 'localhost'
    try:
        local = local or ipaddress.ip_address(url.hostname).is_loopback
    except ValueError:
        pass
    if url.scheme != 'https' and not local:
        fail('自动接入禁止向非本机 HTTP 地址发送凭证；请先配置 HTTPS。')
    return value


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, new_url):
        return None  # Never forward enrollment credentials across a redirect.


def atomic_save(filename, value):
    fd, temp = tempfile.mkstemp(prefix='.enrollment-', dir=os.path.dirname(filename))
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w') as output:
            json.dump(value, output)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temp, filename)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def main():
    if os.geteuid() != 0:
        fail('请以 root 运行。')
    panel = validate_panel(os.environ.get('FORWARDX_ENROLLMENT_PANEL_URL', ''))
    key = os.environ.get('FORWARDX_ENROLLMENT_KEY', '')
    match = re.fullmatch(r'fxe_([a-f0-9]{32})_[a-f0-9]{64}', key)
    if not match:
        fail('缺少有效的 FORWARDX_ENROLLMENT_KEY，请从面板生成批量接入命令。')
    flavor = sys.argv[1] if len(sys.argv) > 1 else 'standard'
    if flavor not in ('standard', 'iptables-only'):
        fail('安装类型只能为 standard 或 iptables-only。')
    package = None
    if flavor == 'iptables-only':
        if len(sys.argv) != 3:
            fail('轻量版必须指定已解压的本地轻量安装包目录；不会下载标准安装器。')
        package = os.path.abspath(sys.argv[2])
        for name in ('install.sh', 'forwardx-agent', 'forwardx-menu'):
            filename = os.path.join(package, name)
            if not os.path.isfile(filename) or os.path.islink(filename):
                fail('本地轻量安装包不完整或包含符号链接。')
    elif os.path.exists('/usr/local/bin/forwardx-agent-iptables-only'):
        fail('检测到轻量 Agent，拒绝运行标准安装器；请显式选择 iptables-only 和本地包目录。')
    hostname = os.environ.get('FORWARDX_HOST_NAME', socket.gethostname()).strip()[:128]
    if not hostname or any(ord(char) < 32 or ord(char) == 127 for char in hostname):
        fail('主机名称无效。')
    directory = os.environ.get('FORWARDX_ENROLLMENT_STATE_DIR', '/etc/forwardx/agent/enrollment')
    if os.path.islink(directory):
        fail('拒绝使用符号链接作为接入状态目录。')
    os.makedirs(directory, mode=0o700, exist_ok=True)
    os.chmod(directory, 0o700)
    scope = hashlib.sha256((panel + ':' + match.group(1)).encode()).hexdigest()
    filename = os.path.join(directory, scope + '.json')
    # One process owns the identity/installation until the installer exits.
    lock_fd = os.open(os.path.join(directory, '.lock'), os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    with os.fdopen(lock_fd, 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        config_path = os.environ.get('FORWARDX_ENROLLMENT_CONFIG_PATH', '/etc/forwardx/agent/config.json')
        existing_config = None
        if os.path.exists(config_path):
            with open(config_path) as config:
                existing_config = json.load(config)
        if os.path.islink(filename):
            fail('拒绝读取符号链接形式的安装身份。')
        if os.path.exists(filename):
            with open(filename) as saved:
                state = json.load(saved)
            os.chmod(filename, 0o600)
        else:
            state = {'panelUrl': panel, 'registrationId': secrets.token_hex(32)}
            atomic_save(filename, state)  # Survives a failed request/lost response.
        if state.get('panelUrl') != panel or not re.fullmatch(r'[a-f0-9]{64}', state.get('registrationId', '')):
            fail('本地安装身份损坏，请先备份并人工检查。')
        token = state.get('token')
        if existing_config and (not token or existing_config.get('token') != token or existing_config.get('panelUrl', '').rstrip('/') != panel):
            fail('已有不同的 Agent 配置，拒绝覆盖或接管；请使用原 Token 的恢复命令。')
        proxy = os.environ.get('FORWARDX_AGENT_PROXY_URL')
        handlers = [NoRedirect(), urllib.request.HTTPSHandler(context=ssl.create_default_context())]
        if proxy:
            handlers.append(urllib.request.ProxyHandler({'http': proxy, 'https': proxy}))
        opener = urllib.request.build_opener(*handlers)
        if not token:
            request = urllib.request.Request(panel + '/api/agent/enroll',
                data=json.dumps({'registrationId': state['registrationId'], 'hostname': hostname}).encode(),
                headers={'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'}, method='POST')
            result = None
            for attempt in range(4):
                try:
                    with opener.open(request, timeout=30) as response:
                        result = json.loads(response.read(65537))
                    break
                except urllib.error.HTTPError as error:
                    if error.code not in (429, 500, 502, 503, 504) or attempt == 3:
                        fail('接入失败 HTTP %s；请检查自动接入开关、凭证有效期和剩余数量。' % error.code)
                    time.sleep(min(60, max(1, int(error.headers.get('Retry-After', '3')))))
                except (urllib.error.URLError, TimeoutError, OSError):
                    if attempt == 3:
                        fail('面板连接失败；本地安装身份已保留，可使用同一命令重试。')
                    time.sleep(3)
            if not isinstance(result, dict) or not isinstance(result.get('token'), str) or not re.fullmatch(r'[a-f0-9]{64}', result['token']) or type(result.get('hostId')) is not int or result['hostId'] <= 0:
                fail('面板返回的接入结果无效，拒绝运行安装器。')
            token = result['token']
            state.update(token=token, hostId=result['hostId'])
            atomic_save(filename, state)
        if not isinstance(token, str) or not re.fullmatch(r'[a-f0-9]{64}', token):
            fail('本地独立 Token 无效。')
        env = dict(os.environ)
        env.pop('FORWARDX_ENROLLMENT_KEY', None)
        env.update(PANEL_URL=panel, FORWARDX_PANEL_URL=panel, FORWARDX_AGENT_TOKEN=token)
        if flavor == 'iptables-only':
            # Only the supplied offline kernel-only installer can execute here.
            subprocess.run(['bash', os.path.join(package, 'install.sh')], env=env, check=True)
        else:
            # Download without the bootstrap Authorization header, and disallow
            # redirects. Never pipe a failed/partial download into a root shell.
            with opener.open(panel + '/api/agent/install.sh', timeout=60) as response:
                installer = response.read(2 * 1024 * 1024 + 1)
            if len(installer) > 2 * 1024 * 1024 or not installer.startswith(b'#!/bin/bash'):
                fail('标准安装器格式或大小无效。')
            with tempfile.TemporaryDirectory(prefix='.installer-', dir=directory) as temporary:
                script = os.path.join(temporary, 'install.sh')
                with open(script, 'wb') as output:
                    output.write(installer)
                subprocess.run(['bash', '-n', script], check=True)
                subprocess.run(['bash', script, 'upgrade' if existing_config else 'install', token], env=env, check=True)
        print('自动接入完成，主机 ID %s；独立凭证已保存在本机，请勿复制 enrollment 目录制作镜像。' % state.get('hostId', '?'))


try:
    main()
except (RuntimeError, OSError, ValueError, urllib.error.URLError, subprocess.CalledProcessError) as error:
    # Do not dump response bodies, environment variables or secret-bearing args.
    message = str(error) if isinstance(error, RuntimeError) else '安装未完成；本地身份及已领取凭证已保留，请检查环境后重试。'
    print('[ForwardX Enrollment] ' + message, file=sys.stderr)
    sys.exit(1)
FORWARDX_ENROLLMENT_PY
