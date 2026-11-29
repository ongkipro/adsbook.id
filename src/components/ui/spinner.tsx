import { cn } from "@/lib/utils"
import { Loader2Icon } from "lucide-react"

/**
 * shadcn spinner (base-nova). For a loading state that stands on its own: it is
 * a status with a name. Inside a Button the label already says what is
 * happening, so a plain `Loader2 aria-hidden` stays there. The label is
 * Indonesian, the admin's language.
 */
function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <Loader2Icon data-slot="spinner" role="status" aria-label="Memuat" className={cn("size-4 animate-spin", className)} {...props} />
  )
}

export { Spinner }
