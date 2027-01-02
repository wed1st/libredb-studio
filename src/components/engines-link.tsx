"use client";

import Link from "next/link";
import { Button } from "@/components/ui/button";
import { adminSectionPath } from "@/lib/admin-sections";
import type { EngineRefusal } from "@/lib/catalog/client-catalog";
import { enginesLabel } from "@/lib/connection-availability";

/** The button under a page that refuses its connection for `refusal`: to Admin, Engines, where that says what helps. */
export function EnginesLink({ refusal }: { readonly refusal: EngineRefusal }) {
  const label = enginesLabel(refusal);
  return label === null ? null : (
    <Button asChild variant="outline" className="max-md:h-11">
      <Link href={adminSectionPath("providers")}>{label}</Link>
    </Button>
  );
}
