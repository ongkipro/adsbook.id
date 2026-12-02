import { Info } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";

export const METRIC_INFO_TRIGGER_CLASS =
  "inline-flex size-6 shrink-0 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600";

export function MetricInfoPopoverPanel({
  label,
  description,
  align = "end",
}: {
  label: string;
  description: string;
  align?: "start" | "end";
}) {
  return (
    <Popover defaultOpen>
      <PopoverTrigger
        data-inline-info=""
        className={METRIC_INFO_TRIGGER_CLASS}
        aria-label={`Penjelasan ${label}`}
      >
        <Info className="size-3.5" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent align={align} side="bottom" className="w-64 p-3 text-xs leading-5 text-slate-700">
        <p className="font-semibold text-slate-950">{label}</p>
        <p className="mt-1 text-slate-600">{description}</p>
      </PopoverContent>
    </Popover>
  );
}
