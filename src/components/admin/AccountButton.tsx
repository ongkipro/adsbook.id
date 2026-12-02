import { ChevronDown, UserRound } from "lucide-react";
import type { BillingPlanTone } from "@/lib/billing-badge";

/** The store's plan as the account button carries it (owner and admin only). */
/** `label` is the short word (PRO, Preview, Tenggang, Berakhir); `title` the sentence with the end date. */
export type AccountPlan = { tone: BillingPlanTone; label: string; title: string };

/** One tone per plan state, shared by the avatar badge and the desktop chip. */
export const ACCOUNT_PLAN_TONE: Record<BillingPlanTone, string> = {
  pro: "bg-blue-600 text-white",
  preview: "bg-slate-200 text-slate-700",
  grace: "bg-amber-500 text-white",
  expired: "bg-rose-600 text-white",
};

/** The avatar dot: Preview is quiet grey, a paid store blue, grace amber, expired red. */
const ACCOUNT_PLAN_DOT: Record<BillingPlanTone, string> = {
  pro: "bg-blue-600",
  preview: "bg-slate-400",
  grace: "bg-amber-500",
  expired: "bg-rose-600",
};

/**
 * The account menu's trigger face. AdminShell renders it as a plain button
 * until the first click, then the same face inside AccountMenu's real
 * trigger, so the top bar looks identical before and after the menu loads.
 *
 * The store's plan (PRO, Preview, Tenggang, Berakhir) rides on this button
 * rather than on a link of its own: the menu it opens has Langganan, so one
 * target carries both. A phone shows a dot in the plan's tone on the avatar;
 * from `lg` the plan is a chip beside the role.
 */
export function AccountFace({ label, showLabel, plan }: { label: string; showLabel: boolean; plan?: AccountPlan | null }) {
  return (
    <>
      <span className="relative grid size-8 place-items-center rounded-full bg-slate-900 text-white" aria-hidden="true">
        <UserRound className="size-4" />
        {/* A phone has no room for a word at the 12px type floor: a dot in the plan's tone; the menu names it. */}
        {plan && (
          <span data-account-plan={plan.tone} className={`absolute -right-0.5 -bottom-0.5 size-3 rounded-full ring-2 ring-white lg:hidden ${ACCOUNT_PLAN_DOT[plan.tone]}`} />
        )}
      </span>
      {showLabel && <span className="hidden text-sm font-medium lg:inline">{label}</span>}
      {plan && (
        <span data-account-plan-chip={plan.tone} className={`hidden rounded-full px-1.5 py-0.5 text-xs leading-none font-semibold tracking-wide lg:inline ${ACCOUNT_PLAN_TONE[plan.tone]}`}>
          {plan.label}
        </span>
      )}
      <ChevronDown className="hidden size-3.5 text-slate-400 lg:block" aria-hidden="true" />
    </>
  );
}

/** The account menu's accessible name: the role, then the plan's own sentence when there is one. */
export function accountButtonLabel(label: string, plan?: AccountPlan | null): string {
  return plan ? `Menu akun (${label}) · ${plan.title}` : `Menu akun (${label})`;
}

export function AccountButton({ className, label, showLabel, plan, onClick }: { className: string; label: string; showLabel: boolean; plan?: AccountPlan | null; onClick?: () => void }) {
  return (
    <button type="button" className={className} aria-label={accountButtonLabel(label, plan)} aria-haspopup="menu" aria-expanded={false} onClick={onClick}>
      <AccountFace label={label} showLabel={showLabel} plan={plan} />
    </button>
  );
}
