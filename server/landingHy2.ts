import { isIP } from "node:net";
import { posix } from "node:path";
import { z } from "zod";

export const hy2Port = z.number().int().min(1).max(65535);
const secret = z.string().min(8, "密码至少需要 8 个字符").max(256)
  .refine(value => value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value), "密码不能包含首尾空格或控制字符");
const domain = z.string().trim().min(1).max(253).refine(value =>
  !isIP(value) && value.includes(".") && value.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)),
"请输入证书域名（国际化域名请填 Punycode），不能填写 IP 或通配符");
const pemPath = z.string().trim().min(2).max(512).refine(value =>
  posix.isAbsolute(value) && posix.normalize(value) === value && !value.endsWith("/") && !/[\u0000-\u001f\u007f]/u.test(value),
"请输入落地机上的绝对文件路径");

const hy2Fields = {
  hostId: z.number().int().positive(),
  name: z.string().trim().min(1, "请输入服务名称").max(80),
  port: hy2Port,
  password: secret,
  obfsPassword: secret.optional(),
};

export const hy2ManagedInput = z.object(hy2Fields).refine(({ password, obfsPassword }) => password !== obfsPassword, {
  path: ["obfsPassword"], message: "混淆密码不能与认证密码相同",
});

export const hy2DraftInput = z.object({
  ...hy2Fields,
  certificate: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("acme"), domain, email: z.string().trim().email("请输入有效的 ACME 联系邮箱").max(254) }),
    z.object({ mode: z.literal("existing"), domain, cert: pemPath, key: pemPath }),
    z.object({ mode: z.literal("selfSigned"), cert: pemPath, key: pemPath }),
  ]),
}).superRefine(({ certificate, password, obfsPassword }, ctx) => {
  if (certificate.mode !== "acme" && certificate.cert === certificate.key) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["certificate", "key"], message: "证书和私钥必须使用不同文件" });
  }
  if (obfsPassword === password) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["obfsPassword"], message: "混淆密码不能与认证密码相同" });
});

export function renderHy2ServerConfig(input: z.output<typeof hy2DraftInput>) {
  const { port, certificate, password, obfsPassword } = input;
  const transportSecurity = certificate.mode === "acme"
    ? { acme: { domains: [certificate.domain], email: certificate.email, type: "http" } }
    : { tls: { cert: certificate.cert, key: certificate.key } };
  // JSON is valid YAML; serialize credentials as values, never as template source.
  return JSON.stringify({
    listen: `:${port}`,
    ...transportSecurity,
    auth: { type: "password", password },
    ...(obfsPassword ? { obfs: { type: "salamander", salamander: { password: obfsPassword } } } : {}),
  }, null, 2) + "\n";
}
