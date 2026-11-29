import * as React from "react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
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
  /** True while the keyboard is moving through the days: the focused day follows focusDate. */
  keyboardInDays: React.RefObject<boolean>;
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
  keyboardInDays,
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
      {/* One tab stop for the calendar; arrows move a day or a week, Home/End the row.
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
          // Rows start on Sunday (ADMIN_WEEKDAY_NAMES, adminMonthGrid): Home/End stay in the row.
          const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
          const step: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, Home: -weekday, End: 6 - weekday };
          if (!(event.key in step)) return;
          event.preventDefault();
          const next = addDays(date, step[event.key]);
          if (next > today) return;
          // Set before the move: a month change unmounts the focused day, which
          // would otherwise leave nothing to say focus belongs in the calendar.
          keyboardInDays.current = true;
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
              // Focusable while disabled (aria-disabled, not disabled): the arrows can
              // cross a day the span cap forbids without stranding the focus on it.
              aria-disabled={disabled || undefined}
              data-date={date}
              tabIndex={date === focusDate ? 0 : -1}
              ref={date === focusDate ? (element) => { if (element && keyboardInDays.current && element.ownerDocument.activeElement !== element) element.focus(); } : undefined}
              onClick={() => { if (!disabled) onPick(date); }}
              onMouseEnter={() => onHover(date)}
              onFocus={() => { onHover(date); if (date !== focusDate) onFocusDate(date); }}
              onBlur={(event) => { if (!event.relatedTarget?.closest?.("[data-day-grid]")) keyboardInDays.current = false; }}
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
  // The preset list's one tab stop: the active preset, else the first.
  const [presetFocus, setPresetFocus] = React.useState(
    () => (presets.some((option) => option.value === value.filter) ? value.filter : presets[0]?.value ?? ""),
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

  // How many months are on screen: two from `sm`, one on a phone.
  const [monthsShown, setMonthsShown] = React.useState(2);
  React.useEffect(() => {
    const media = window.matchMedia("(min-width: 640px)");
    const update = () => setMonthsShown(media.matches ? 2 : 1);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const lastShown = shiftAdminMonth(viewMonth, monthsShown - 1);

  // The arrows can walk the focus out of the months on screen: follow it.
  const moveFocus = (date: string) => {
    setFocusDate(date);
    const month = adminMonthOf(date);
    if (month < viewMonth) setViewMonth(month);
    else if (month > lastShown) setViewMonth(shiftAdminMonth(month, -(monthsShown - 1)));
  };

  // Paging the months keeps the calendar's one tab stop inside them: the same
  // day of the month in the first month shown, never past today.
  const pageMonths = (by: number) => {
    const next = shiftAdminMonth(viewMonth, by);
    setViewMonth(next);
    const day = focusDate.slice(8);
    const candidate = `${next}-${day}`;
    const lastDay = new Date(Date.UTC(Number(next.slice(0, 4)), Number(next.slice(5)), 0)).getUTCDate();
    const clamped = Number(day) > lastDay ? `${next}-${String(lastDay).padStart(2, "0")}` : candidate;
    setFocusDate(clamped > today ? today : clamped);
  };

  const keyboardInDays = React.useRef(false);
  const monthProps = {
    today,
    keyboardInDays,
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
        // fits (a phone), Base UI shifts it inside the 16px collision gutter.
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
          {/* The presets apply on Enter or a click (a radio group would apply one on
              every arrow press and close the popup): a list of buttons with one tab
              stop, the arrows moving between them, the active one pressed. */}
          <div
            role="group"
            aria-label="Periode cepat"
            className="grid max-h-56 grid-cols-1 content-start gap-0 overflow-y-auto border-b border-slate-200 p-1.5 sm:max-h-none sm:border-b-0 sm:border-r"
            onKeyDown={(event) => {
              const keys: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 };
              if (!(event.key in keys) && event.key !== "Home" && event.key !== "End") return;
              const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-preset]")];
              const index = buttons.indexOf(event.target as HTMLButtonElement);
              if (index < 0) return;
              event.preventDefault();
              const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + keys[event.key] + buttons.length) % buttons.length;
              setPresetFocus(buttons[next].dataset.preset!);
              buttons[next].focus();
            }}
          >
            {presets.map((option) => {
              const active = value.filter === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  data-preset={option.value}
                  aria-pressed={active}
                  tabIndex={option.value === presetFocus ? 0 : -1}
                  onClick={() => choosePreset(option.value)}
                  onFocus={() => setPresetFocus(option.value)}
                  className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium transition-colors hover:bg-slate-100 ${
                    active ? "bg-slate-100 font-semibold text-slate-900" : "text-slate-700"
                  }`}
                >
                  <Check
                    className={`size-3.5 shrink-0 ${active ? "opacity-100" : "opacity-0"}`}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate">{option.label}</span>
                </button>
              );
            })}
          </div>

          <div className="p-3">
            <div className="mb-3 flex items-center justify-between gap-2">
              <Button type="button" variant="ghost" size="icon-sm" onClick={() => pageMonths(-1)} aria-label="Bulan sebelumnya">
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
              <Button type="button" variant="ghost" size="icon-sm" onClick={() => canGoNext && pageMonths(1)} disabled={!canGoNext} aria-label="Bulan berikutnya">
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
