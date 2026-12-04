import { Input } from "@/components/ui/input";

type Props = {
  value: string;
  onChange: (name: string) => void;
  suggestion: string;
  multiple: boolean;
};

export function NodeNameField({ value, onChange, suggestion, multiple }: Props) {
  return <label className="block space-y-2">
    <span className="flex justify-between text-sm font-medium">
      节点自定义名称
      <small className="font-normal text-muted-foreground">（可选，留空自动提取链接注释）</small>
      <span className="font-normal text-primary">自动读取链接备注</span>
    </span>
    <Input
      aria-label="节点自定义名称"
      value={value}
      onChange={event => onChange(event.target.value)}
      placeholder={multiple ? "批量添加时使用每条链接自己的备注" : suggestion || "例如 BageVM5GS"}
      className="placeholder:text-muted-foreground/60 focus:placeholder:text-transparent"
    />
  </label>;
}
