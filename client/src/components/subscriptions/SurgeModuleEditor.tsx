import { useEffect, useRef, useState } from "react";
import { GripVertical } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { usePointerListSort } from "./usePointerListSort";
import {
  exportSurgeModule,
  moduleArgumentDefaults,
  readSurgeModules,
  surgeModuleInstallUrl,
  validateSurgeModule,
  writeSurgeModules,
  type SurgeModule,
} from "./surgeTemplateModel";

export function downloadSurgeFile(filename: string, content: string) {
  const url = URL.createObjectURL(
    new Blob([content], { type: "text/plain;charset=utf-8" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename.replace(/[\\/:*?"<>|]/g, "_");
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function SurgeModuleEditor({
  value,
  onChange,
  onError,
}: {
  value: string;
  onChange: (text: string) => void;
  onError: (error: string) => void;
}) {
  const [editor, setEditor] = useState<SurgeModule | null>(null);
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  useEffect(
    () => () => {
      request.current++;
    },
    [],
  );
  const [query, setQuery] = useState("");
  let modules: SurgeModule[] = [];
  let parseError = "";
  try {
    modules = readSurgeModules(value);
  } catch (error) {
    parseError = String(error);
  }
  const commit = (next: SurgeModule[]) => {
    try {
      onChange(writeSurgeModules(value, next));
    } catch (error) {
      onError(String(error));
    }
  };
  const sort = usePointerListSort(
    (from, to) => {
      if (from >= modules.length || to >= modules.length) return;
      const next = [...modules];
      next.splice(to, 0, next.splice(from, 1)[0]);
      commit(next);
    },
    (index) => (
      <div className="rounded border bg-card p-3 shadow-xl">
        {modules[index]?.name}
      </div>
    ),
  );
  const open = (module: SurgeModule | null) => {
    request.current++;
    setBusy(false);
    setEditor(module);
  };
  const inspect = async () => {
    if (!editor) return;
    const token = ++request.current;
    const original = editor;
    setBusy(true);
    try {
      const response = await fetch("/api/v1/module/inspect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          original.url.trim()
            ? { url: original.url.trim() }
            : { content: original.content },
        ),
      });
      const payload = await response.json();
      if (!response.ok || !payload.data?.content)
        throw new Error(payload.msg || "模块解析失败");
      const content = String(payload.data.content);
      const error = validateSurgeModule(content);
      if (error) throw new Error(error);
      if (request.current === token)
        setEditor({
          ...original,
          name:
            content.match(/^#!name=(.*)$/m)?.[1]?.trim() ||
            original.name ||
            (payload.data.kind === "surge"
              ? String(payload.data.name || "Surge Module")
              : "Surge Module"),
          content,
          arguments: {
            ...moduleArgumentDefaults(content),
            ...original.arguments,
          },
        });
    } catch (error) {
      if (request.current === token) onError(String(error));
    } finally {
      if (request.current === token) setBusy(false);
    }
  };
  const save = () => {
    if (!editor) return;
    const error = validateSurgeModule(editor.content);
    if (error) return onError(error);
    if (!editor.name.trim()) return onError("请输入模块名称");
    if (editor.url && !/^https?:\/\/\S+$/i.test(editor.url))
      return onError("模块地址必须为 HTTP(S) URL");
    const next = modules.some((module) => module.id === editor.id)
      ? modules.map((module) => (module.id === editor.id ? editor : module))
      : [...modules, editor];
    commit(next);
    open(null);
  };
  const newModule = () =>
    open({
      id: crypto.randomUUID(),
      name: "",
      url: "",
      content:
        "#!name=New Surge Module\n[MITM]\nhostname = %APPEND% example.com\n",
      enabled: true,
      arguments: {},
    });
  return (
    <section className="space-y-4">
      <div className="rounded border border-primary/30 bg-primary/5 p-3 text-xs">
        Surge 模块在客户端独立安装。这里的目录随模板保存在注释中，不会生成
        [Plugin] 或 [Module]；清单开关不代表客户端启用状态。远程安装使用原始
        URL，定制参数请导出 .sgmodule 后在 Surge 导入。
        <a
          className="ml-1 underline"
          href="https://manual.nssurge.com/profile/module.html"
          target="_blank"
          rel="noreferrer"
        >
          官方说明
        </a>
      </div>
      {parseError ? (
        <p role="alert" className="text-destructive">
          {parseError}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            <Input
              className="max-w-sm"
              placeholder="搜索模块名称或地址"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <Button onClick={newModule}>导入 / 新建模块</Button>
            <Button
              variant="outline"
              onClick={() =>
                downloadSurgeFile(
                  "surge-modules.json",
                  JSON.stringify(
                    modules.filter((module) => module.enabled),
                    null,
                    2,
                  ),
                )
              }
            >
              导出所选安装清单
            </Button>
          </div>
          <div
            className="space-y-2"
            onPointerMove={sort.move}
            onPointerUp={sort.end}
            onPointerCancel={sort.end}
          >
            {modules.map(
              (module, index) =>
                `${module.name} ${module.url}`
                  .toLowerCase()
                  .includes(query.toLowerCase()) && (
                  <article
                    key={module.id}
                    data-pointer-sort-index={index}
                    className="space-y-2 rounded border bg-card p-3"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        aria-label={`拖动模块 ${module.name}`}
                        className="touch-none"
                        onPointerDown={(event) => sort.begin(index, event)}
                      >
                        <GripVertical className="size-4" />
                      </button>
                      <b className="min-w-32 flex-1">{module.name}</b>
                      <label className="flex items-center gap-2 text-xs">
                        纳入清单
                        <Switch
                          checked={module.enabled}
                          onCheckedChange={(enabled) =>
                            commit(
                              modules.map((item) =>
                                item.id === module.id
                                  ? { ...item, enabled }
                                  : item,
                              ),
                            )
                          }
                        />
                      </label>
                      <Button variant="outline" onClick={() => open(module)}>
                        编辑 / 参数
                      </Button>
                      <Button
                        variant="outline"
                        onClick={() => {
                          try {
                            downloadSurgeFile(
                              `${module.name}.sgmodule`,
                              exportSurgeModule(module),
                            );
                          } catch (error) {
                            onError(String(error));
                          }
                        }}
                      >
                        导出 .sgmodule
                      </Button>
                      {/^https?:\/\//i.test(module.url) && (
                        <a
                          className="rounded border px-3 py-2 text-sm"
                          href={surgeModuleInstallUrl(module.url)}
                        >
                          安装到 Surge
                        </a>
                      )}
                      <Button
                        variant="ghost"
                        onClick={() => {
                          if (
                            window.confirm(
                              `从面板目录删除「${module.name}」？不会卸载客户端模块。`,
                            )
                          )
                            commit(
                              modules.filter((item) => item.id !== module.id),
                            );
                        }}
                      >
                        删除
                      </Button>
                    </div>
                    <p className="break-all text-xs text-muted-foreground">
                      {module.url || "本地模块"}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {module.content.match(/^#!desc=(.*)$/m)?.[1] || "无描述"}
                    </p>
                  </article>
                ),
            )}
            {!modules.length && (
              <p className="p-5 text-sm text-muted-foreground">
                暂无模块，可导入 .sgmodule、本地内容或远程地址。
              </p>
            )}
            {sort.overlay}
          </div>
        </>
      )}
      {editor && (
        <Dialog open onOpenChange={(openState) => !openState && open(null)}>
          <DialogContent className="max-h-[85svh] max-w-3xl overflow-auto">
            <DialogHeader>
              <DialogTitle>Surge 模块 · 导入与编辑</DialogTitle>
            </DialogHeader>
            <label className="grid gap-1 text-sm">
              名称
              <Input
                disabled={busy}
                value={editor.name}
                onChange={(event) =>
                  setEditor({ ...editor, name: event.target.value })
                }
              />
            </label>
            <label className="grid gap-1 text-sm">
              远程地址（可选）
              <Input
                disabled={busy}
                value={editor.url}
                onChange={(event) =>
                  setEditor({ ...editor, url: event.target.value })
                }
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={busy}
                variant="outline"
                onClick={() => void inspect()}
              >
                {busy
                  ? "检查中…"
                  : editor.url
                    ? "拉取并检查模块"
                    : "检查粘贴内容"}
              </Button>
              <label className="cursor-pointer rounded border px-3 py-2 text-sm">
                导入 .sgmodule
                <input
                  type="file"
                  accept=".sgmodule,.txt"
                  className="sr-only"
                  disabled={busy}
                  onChange={async (event) => {
                    const file = event.target.files?.[0];
                    if (!file) return;
                    const token = ++request.current;
                    try {
                      const content = await file.text();
                      if (request.current === token)
                        setEditor({
                          ...editor,
                          name:
                            content.match(/^#!name=(.*)$/m)?.[1] ||
                            file.name.replace(/\.sgmodule$/i, ""),
                          url: "",
                          content,
                          arguments: moduleArgumentDefaults(content),
                        });
                    } catch (error) {
                      onError(String(error));
                    }
                  }}
                />
              </label>
            </div>
            <label className="grid gap-1 text-sm">
              模块源码
              <textarea
                aria-label="Surge 模块源码"
                disabled={busy}
                className="min-h-52 rounded border bg-background p-2 font-mono text-xs"
                value={editor.content}
                onChange={(event) =>
                  setEditor({ ...editor, content: event.target.value })
                }
              />
            </label>
            <fieldset className="space-y-2 rounded border p-3">
              <legend className="px-1 text-sm">参数（用于本地导出）</legend>
              {Object.entries(moduleArgumentDefaults(editor.content)).map(
                ([name, defaultValue]) => (
                  <label key={name} className="grid gap-1 text-xs">
                    {name}
                    <Input
                      value={editor.arguments[name] ?? defaultValue}
                      onChange={(event) =>
                        setEditor({
                          ...editor,
                          arguments: {
                            ...editor.arguments,
                            [name]: event.target.value,
                          },
                        })
                      }
                    />
                  </label>
                ),
              )}
              <p className="text-xs text-muted-foreground">
                使用 Surge 原生 #!arguments
                和三重花括号占位符；不拼接非原生查询参数。
              </p>
            </fieldset>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => open(null)}>
                取消
              </Button>
              <Button disabled={busy} onClick={save}>
                保存到目录草稿
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
