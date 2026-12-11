// Presentation only. Never mutate persisted diagnostics or translate arbitrary payloads.
const statuses: Record<string, string> = {
  'reconciliation-coalesced': '已收到心跳，本次未完整核对配置', 'local-state-requested': '等待节点上报本地状态',
  'recovery-pending': '恢复尚未完成', stable: '配置一致', 'actions-pending': '有待执行操作', reconciling: '正在核对配置',
};
const fields: Record<string, string> = {
  host: '节点', name: '名称', rule: '规则', service: '服务', tunnel: '隧道', port: '端口', proto: '协议', target: '目标', type: '类型',
  expectedRules: '预期规则', reportedRules: '上报规则', reportedServices: '上报服务', actions: '操作', pendingApply: '待应用', pendingRemove: '待移除', drift: '配置差异',
  metricsWatching: '正在查看指标', interactiveTasks: '交互任务', nextInterval: '下次心跳（秒）', recoveryPending: '等待恢复', requestLocalState: '请求本地状态',
  reported: '上报条数', accepted: '计入条数', routedAway: '转计条数', ignored: '忽略条数', bytes: '计入字节（入/出）', hostBytes: '主机累计字节（入/出）', duplicate: '重复上报', duration: '耗时',
  user: '用户', group: '转发组', member: '成员', domain: '域名', value: '记录值', values: '记录值', method: '方法', path: '路径', stage: '阶段', reason: '原因', signed: '携带签名', verified: '验证通过',
  task: '任务', edge: '链路', round: '轮次', sent: '已发送', failed: '失败', event: '事件', silenceMs: '无活动毫秒数', ready: '已就绪', offset: '偏移', sources: '时间源', durationMs: '耗时（毫秒）',
};
const phrases: [string, string][] = [
  ['[Agent Traffic] summary','[节点流量]'], ['[Agent Traffic] slow','[节点流量] 处理较慢'], ['[Agent Traffic] Error','[节点流量] 处理失败'],
  ['[AgentHeartbeat] summary','[节点心跳]'], ['[Rule] status','[规则状态]'], ['[Landing]','[落地服务]'],
  ['runtime state marked for reapply','运行配置等待重新应用'], ['runtime state reconciling from local snapshot','正在根据节点快照核对配置'], ['local listener missing; rule marked for reapply','本地监听缺失，规则等待重新应用'], [' complete ready=', ' 恢复完成 ready='], ['Fast offline confirmed','面板判定离线'],
  ['Presence recovery failed','节点在线状态恢复失败'], ['Delayed offline notify failed','延迟离线通知失败'], ['Prime failed','初始化节点状态失败'], ['Online forward-group evaluation failed','节点上线后评估转发组失败'], ['Offline forward-group evaluation failed','节点离线后评估转发组失败'], ['Fast online transition failed','更新节点上线状态失败'], ['Fast offline transition failed','更新节点离线状态失败'], ['Fast liveness transition queue failed','处理节点在线状态队列失败'], ['Recent Agent activity heartbeat refresh failed','根据节点活动刷新心跳失败'],
  ['Checking latest version','正在检查最新版本'], [' (force)','（强制刷新）'], ['Check failed:', '检查失败：'], ['source=release','来源：正式发布'], ['source=tag','来源：版本标签'], ['source=main','来源：主分支'],
  ['Agent protocol clock calibrated','Agent 协议时钟已校准'], ['calibration failed','校准失败'], ['usable sources','可用时间源'], ['using the existing protocol clock','继续使用现有协议时钟'], ['no valid HTTPS time sources configured','未配置有效的 HTTPS 时间源'], ['single-source fallback','已回退到单一时间源'], ['external calibration disabled; Agent protocol uses system time','外部校时已关闭，Agent 协议使用系统时间'],
  ['Scheduled tasks started with overlap guards and staggered startup','定时任务已错峰启动，同一任务不会重叠执行'], ['SQLite opened at','已打开 SQLite 数据库：'], ['Initialization complete','初始化完成'], ['admin exists','已有管理员账号'], ['no admin yet','尚无管理员账号'], ['Preserved current rule probe state count=', '保留规则探测状态，条数：'],
  ['Forward group failover error:', '转发组故障切换评估失败：'], ['Forward group evaluation failed for','健康评估失败，转发组'], ['queued health evaluation failed; retrying in','健康评估失败，重试延迟：'], ['forward-group and DDNS maintenance completed slowly','转发组与 DDNS 维护耗时较长'],
  ['queue failed','任务未入队'], ['Target Agent probe capability is unavailable or stale','目标节点的探测能力信息不可用或已过期'], ['Agent report failed:', '处理节点上报失败：'], ['durable Agent Link task finalization was not accepted','探测任务的最终状态未被接受'], ['timeout persistence failed','保存任务超时状态失败'],
  ['Polling failed:', '轮询失败：'], ['Host status notify failed','节点状态通知发送失败'], ['Host status notify','节点状态通知'], ['fetch failed','网络请求失败'], ['delivery issue','推送异常'], ['no-active-stream','没有活动的事件连接'], ['invalid-auth-proof','认证凭据无效'], [' rejected method=', ' 请求已拒绝 method='],
];
const supported = /^\[(?:Agent Traffic|AgentHeartbeat|Rule|Landing|AgentRecovery|HostStatus|Update|PanelClock|Scheduler|Database|ForwardGroup|DDNS|AgentLink|Telegram|AgentEvent|AgentAuth)\]/;
export function localizedPanelMessage(raw: string): string {
  if (/^BadRequestError: request aborted(?:\r?\n|$)/.test(raw)) return `请求体尚未接收完整，连接已断开。\n${raw}`;
  if (!supported.test(raw)) return raw;
  // v2.4.212 stored these summaries in Chinese. No original English text exists.
  if (/^\[(?:AgentHeartbeat|Rule|Landing|AgentRecovery|HostStatus)\] (?:节点|落地服务|已校正)/.test(raw)) return raw;
  const newline = raw.indexOf('\n');
  let line = newline < 0 ? raw : raw.slice(0, newline);
  if (line.startsWith('[AgentHeartbeat] summary') && line.includes(' status=reconciliation-coalesced ')) {
    line = line.replace(/ expectedRules=\d+ reportedRules=\d+ reportedServices=\d+ actions=\d+ pendingApply=\d+ pendingRemove=\d+ drift=\d+/, '');
  }
  line = line.replace(/\[HostStatus\] Primed (\d+) stale online host\(s\) silently/, '[节点状态] 已校正 $1 个节点的过期在线状态，未发送通知')
    .replace(/\[Update\] Current (\S+), latest (\S+)/, '[版本检查] 当前版本 $1｜最新版本 $2')
    .replace(/\bstatus=([\w-]+)/g, (all, s: string) => statuses[s] ?? all)
    .replace(/ running=(true|false)/g, (_, s) => s === 'true' ? '｜运行中' : '｜当前未运行');
  line = line.replace(/ actionOp=(remove|apply) outcome=(skipped|failed|succeeded) issuedAt=(\d+)( effect=stop)?/, (_, operation, outcome, issuedAt, stop) => {
    const verb = operation === 'apply' ? '应用配置' : stop ? '停止服务' : '移除';
    const result = outcome === 'skipped' ? '已跳过旧清理指令' : outcome === 'failed' ? `${verb}失败` : `Agent 已确认${verb}成功`;
    return `｜${result}（issuedAt=${issuedAt}）`;
  });
  for (const [from, to] of phrases) if (line.includes(from)) line = line.replaceAll(from, to);
  line = line.replace(/ (\w+)=([^\s]+)/g, (all, k: string, v: string) => fields[k] ? `｜${fields[k]}：${v === 'true' ? '是' : v === 'false' ? '否' : v}` : all);
  return line + (newline < 0 ? '' : raw.slice(newline));
}
