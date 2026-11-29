import * as React from "react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { RadioGroup, RadioGroupOption } from "@/components/ui/radio-group";
import { FILTER_TRIGGER_CLASS } from "./filter-bar";
import { adminDateSelectionLabel, type AdminDateRangeProps as Props } from "./AdminDateRangeFilter";
import {
  CalendarDays,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import {
  ADMIN_CUSTOM_DATE_FILTER,
  ADMIN_DATE_FILTER_OPTIONS,
  ADMIN_MAX_CUSTOM_RANGE_DAYS,
  ADMIN_MONTH_NAMES,
  ADMIN_WEEKDAY_NAMES,
  adminMonthGrid,
  adminMonthOf,
  daysBetweenAdminDates,
  formatAdminDateRangeLabel,
  formatJakartaDate,
  isWithinAdminRange,
  resolveAdminDateSelection,
  shiftAdminMonth,
} from "../../lib/admin-date-filter";




/** "22 Agu 2026" for the read-only range boxes; a dash placeholder when unset. */
function formatBoxDate(date: string) {
  if (!date) return "—";
  const [year, month, day] = date.split("-").map(Number);
  return `${day} ${ADMIN_MONTH_NAMES[(month || 1) - 1].slice(0, 3)} ${year}`;
}

/** "Senin, 22 Agustus 2026" — the name a screen reader reads for a day (the button shows "22"). */
const DAY_NAMES = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];
function spokenDate(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  const weekday = DAY_NAMES[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  return `${weekday}, ${day} ${ADMIN_MONTH_NAMES[month - 1]} ${year}`;
}

/** The ISO date `days` away, in UTC, so a WIB day never shifts. */
function addDays(date: string, days: number) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

type CalendarMonthProps = {
  ym: string;
  /** The day that takes Tab in this grid (roving tabindex); arrows move it. */
  focusDate: string;
  onFocusDate: (date: string) => void;
  today: string;
  start: string;
  end: string;
  hover: string;
  onHover: (date: string) => void;
  onPick: (date: string) => void;
  isDisabled: (date: string) => boolean;
};

function CalendarMonth({
  ym,
  today,
  start,
  end,
  hover,
  onHover,
  onPick,
  isDisabled,
  focusDate,
  onFocusDate,
}: CalendarMonthProps) {
  const weeks = adminMonthGrid(ym);
  // While an end is being chosen, the not-yet-committed hover previews the range.
  const previewEnd = end || hover;

  return (
    <div className="min-w-0 flex-1">
      <div className="mb-2 grid grid-cols-7 text-center">
        {ADMIN_WEEKDAY_NAMES.map((name) => (
          <span key={name} className="text-xs font-semibold uppercase text-slate-500">
            {name}
          </span>
        ))}
      </div>
      {/* One tab stop per month; arrows move a day or a week, Home/End the week.
          A labelled group: the ARIA date-table role would also need rows and cells. */}
      <div
        role="group"
        data-day-grid
        aria-label={`${ADMIN_MONTH_NAMES[Number(ym.slice(5)) - 1]} ${ym.slice(0, 4)}`}
        className="grid grid-cols-7 gap-y-1"
        onKeyDown={(event) => {
          const target = event.target as HTMLElement;
          const date = target.dataset.date;
          if (!date) return;
          const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
          const step: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, Home: -((weekday + 6) % 7), End: 6 - ((weekday + 6) % 7) };
          if (!(event.key in step)) return;
          event.preventDefault();
          const next = addDays(date, step[event.key]);
          if (next > today) return;
          onFocusDate(next);
        }}
      >
        {weeks.flat().map((date, index) => {
          if (!date) return <span key={`blank-${index}`} aria-hidden="true" />;
          const day = Number(date.slice(-2));
          const disabled = isDisabled(date);
          const isStart = date === start;
          const isEnd = date === end;
          const inRange = isWithinAdminRange(date, start, previewEnd);
          const isEndpoint = isStart || isEnd || (!!start && !end && date === hover);
          const isToday = date === today;

          return (
            <button
              key={date}
              type="button"
              disabled={disabled}
              data-date={date}
              tabIndex={date === focusDate ? 0 : -1}
              ref={date === focusDate ? (element) => { if (element && element.ownerDocument.activeElement?.closest("[data-day-grid]")) element.focus(); } : undefined}
              onClick={() => onPick(date)}
              onMouseEnter={() => onHover(date)}
              onFocus={() => { onHover(date); if (date !== focusDate) onFocusDate(date); }}
              aria-label={`${spokenDate(date)}${isToday ? ", hari ini" : ""}`}
              aria-pressed={isStart || isEnd}
              className={[
                "mx-auto grid h-8 w-8 place-items-center rounded-lg text-xs tabular-nums transition-colors",
                disabled
                  ? "cursor-not-allowed text-slate-300"
                  : "text-slate-700 hover:bg-slate-100",
                inRange && !isEndpoint ? "bg-blue-50 text-blue-700" : "",
                isEndpoint ? "bg-blue-600 font-semibold text-white hover:bg-blue-600" : "",
                isToday && !isEndpoint ? "font-semibold text-blue-700 ring-1 ring-inset ring-blue-200" : "",
              ].join(" ")}
            >
              {day}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function AdminDateRangePanel({
  value,
  onChange,
  disabled = false,
  hiddenPresets = [],
  maxCustomRangeDays = ADMIN_MAX_CUSTOM_RANGE_DAYS,
  className = "",
}: Props) {
  // Mounted on the first click (AdminDateRangeFilter), so it starts open.
  const [open, setOpen] = React.useState(true);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const [align, setAlign] = React.useState<"start" | "end">("start");
  const [draftStart, setDraftStart] = React.useState(value.start);
  const [draftEnd, setDraftEnd] = React.useState(value.end);
  const [hover, setHover] = React.useState("");
  const [focusDate, setFocusDate] = React.useState(value.end || value.start || formatJakartaDate(new Date()));

  const today = formatJakartaDate(new Date());
  // Left month; the right is always the next one. Opens on the month that
  // holds the current selection, else the current month.
  const [viewMonth, setViewMonth] = React.useState(() =>
    adminMonthOf(value.end || value.start || today),
  );

  // Reopening shows what is in force, not a stale draft, and jumps the calendar
  // back to it.
  React.useEffect(() => {
    if (open) {
      setDraftStart(value.start);
      setDraftEnd(value.end);
      setHover("");
      setViewMonth(adminMonthOf(value.end || value.start || today));
      setFocusDate(value.end || value.start || today);
    }
  }, [open, value.start, value.end, today]);

  const presets = ADMIN_DATE_FILTER_OPTIONS.filter(
    (option) => !hiddenPresets.includes(option.value),
  );

  const draft = resolveAdminDateSelection(ADMIN_CUSTOM_DATE_FILTER, {
    customRange: { start: draftStart, end: draftEnd },
    maxCustomRangeDays,
  });

  const isDisabled = React.useCallback(
    (date: string) => {
      if (date > today) return true; // no future
      // While choosing an end, forbid a day that would exceed the span cap —
      // the same ceiling the old numeric inputs enforced (REQ-156).
      if (draftStart && !draftEnd) {
        return Math.abs(daysBetweenAdminDates(draftStart, date)) + 1 > maxCustomRangeDays;
      }
      return false;
    },
    [today, draftStart, draftEnd, maxCustomRangeDays],
  );

  const pickDate = (date: string) => {
    // Start a fresh range on the first click, or once a whole range exists.
    if (!draftStart || (draftStart && draftEnd)) {
      setDraftStart(date);
      setDraftEnd("");
      setHover("");
      return;
    }
    // Second click completes it, ordering the two ends.
    if (date < draftStart) {
      setDraftEnd(draftStart);
      setDraftStart(date);
    } else {
      setDraftEnd(date);
    }
  };

  const choosePreset = (filter: string) => {
    onChange({ filter, start: "", end: "" });
    setOpen(false);
  };

  const applyCustom = () => {
    if (!draft.ok) return;
    onChange({ filter: ADMIN_CUSTOM_DATE_FILTER, start: draftStart, end: draftEnd });
    setOpen(false);
  };

  const rightMonth = shiftAdminMonth(viewMonth, 1);
  // Never let the left month sit in the future; the right may reach today.
  const canGoNext = rightMonth <= adminMonthOf(today);

  // The arrows can walk the focus out of the months on screen: follow it.
  const moveFocus = (date: string) => {
    setFocusDate(date);
    const month = adminMonthOf(date);
    if (month < viewMonth) setViewMonth(month);
    else if (month > shiftAdminMonth(viewMonth, 1)) setViewMonth(shiftAdminMonth(month, -1));
  };

  const monthProps = {
    today,
    onFocusDate: moveFocus,
    start: draftStart,
    end: draftEnd,
    hover,
    onHover: setHover,
    onPick: pickDate,
    isDisabled,
  };

  return (
    // A popover, not a menu: it holds a calendar, fields and buttons, which a
    // role="menu" container hides from the arrow keys and misnames.
    <Popover
      open={open}
      onOpenChange={(next) => {
        // Open rightward from the trigger's left edge when the panel fits;
        // otherwise line its right edge up with the trigger. Where neither
        // fits (a phone), Radix shifts it inside the 16px collision gutter.
        // 704 is the panel's 44rem cap below.
        const trigger = triggerRef.current?.getBoundingClientRect();
        if (next && trigger) {
          const width = Math.min(704, window.innerWidth - 32);
          setAlign(trigger.left + width <= window.innerWidth - 16 ? "start" : "end");
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger disabled={disabled} render={<button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          className={`${FILTER_TRIGGER_CLASS} ${className}`} />}>
          <CalendarDays className="size-4 shrink-0 text-slate-400" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{adminDateSelectionLabel(value)}</span>
          <ChevronDown className="size-4 shrink-0 text-slate-400" aria-hidden="true" />
        </PopoverTrigger>
      <PopoverContent
        align={align}
        collisionPadding={16}
        aria-label="Pilih periode"
        className="w-[min(44rem,calc(100vw-2rem))] gap-0 p-0"
      >
        <div className="grid grid-cols-1 gap-0 sm:grid-cols-[11rem_1fr]">
          {/* The presets are one choice: a radio group (arrow keys, one tab stop). */}
          <RadioGroup
            aria-label="Periode cepat"
            value={value.filter === ADMIN_CUSTOM_DATE_FILTER ? null : value.filter}
            onValueChange={(next) => choosePreset(String(next))}
            className="max-h-56 content-start gap-0 overflow-y-auto border-b border-slate-200 p-1.5 sm:max-h-none sm:border-b-0 sm:border-r"
          >
            {presets.map((option) => {
              const active = value.filter === option.value;
              return (
                <RadioGroupOption
                  key={option.value}
                  value={option.value}
                  variant="bare"
                  className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium hover:bg-slate-100 ${
                    active ? "bg-slate-100 font-semibold text-slate-900" : "text-slate-700"
                  }`}
                >
                  <Check
                    className={`size-3.5 shrink-0 ${active ? "opacity-100" : "opacity-0"}`}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate">{option.label}</span>
                </RadioGroupOption>
              );
            })}
          </RadioGroup>

          <div className="p-3">
            <div className="mb-3 flex items-center justify-between gap-2">
              <Button type="button" variant="ghost" size="icon-sm" onClick={() => setViewMonth(shiftAdminMonth(viewMonth, -1))} aria-label="Bulan sebelumnya">
                <ChevronLeft aria-hidden="true" />
              </Button>
              <div className="flex flex-1 items-center justify-around gap-2 text-xs font-semibold text-slate-900">
                <span>
                  {ADMIN_MONTH_NAMES[Number(viewMonth.slice(5)) - 1]} {viewMonth.slice(0, 4)}
                </span>
                <span className="hidden sm:inline">
                  {ADMIN_MONTH_NAMES[Number(rightMonth.slice(5)) - 1]} {rightMonth.slice(0, 4)}
                </span>
              </div>
              <Button type="button" variant="ghost" size="icon-sm" onClick={() => canGoNext && setViewMonth(shiftAdminMonth(viewMonth, 1))} disabled={!canGoNext} aria-label="Bulan berikutnya">
                <ChevronRight aria-hidden="true" />
              </Button>
            </div>

            <div className="flex gap-5">
              <CalendarMonth ym={viewMonth} focusDate={focusDate} {...monthProps} />
              {/* Two months on desktop; one on a phone, navigated by the arrows. */}
              <div className="hidden flex-1 sm:block">
                <CalendarMonth ym={rightMonth} focusDate={focusDate} {...monthProps} />
              </div>
            </div>

            <div className="mt-3 flex flex-col gap-2 border-t border-slate-100 pt-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2 text-xs">
                <span className="min-w-0 rounded-lg border border-slate-200 px-2.5 py-1.5 font-medium text-slate-900">
                  {formatBoxDate(draftStart)}
                </span>
                <span className="text-slate-400">–</span>
                <span className="min-w-0 rounded-lg border border-slate-200 px-2.5 py-1.5 font-medium text-slate-900">
                  {formatBoxDate(draftEnd)}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => setOpen(false)}
                  className="flex-1 sm:flex-none"
                >
                  Batal
                </Button>
                <Button
                  type="button"
                  onClick={applyCustom}
                  disabled={!draft.ok}
                  className="flex-1 sm:flex-none"
                >
                  Terapkan
                </Button>
              </div>
            </div>
            <p
              className={`mt-2 text-xs ${draft.ok || !draftStart || !draftEnd ? "text-slate-500" : "text-red-600"}`}
              role={draft.ok ? undefined : "alert"}
            >
              {!draftStart || !draftEnd
                ? `Pilih rentang di kalender · maksimal ${maxCustomRangeDays} hari · waktu Jakarta (WIB)`
                : draft.ok
                  ? `${formatAdminDateRangeLabel(draftStart, draftEnd)} · waktu Jakarta (WIB)`
                  : draft.reason}
            </p>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
