"use client";

import { useRouter } from "next/navigation";
import { useCallback } from "react";
import { useToast } from "@/hooks/use-toast";
import { adminSectionPath } from "@/lib/admin-sections";
import type { EngineRefusal } from "@/lib/catalog/client-catalog";
import {
  enginesLabel,
  refusalVariant,
  sentenceForAdmin,
  unavailableConnectionNotice,
} from "@/lib/connection-availability";

type Refuse = (connection: { readonly name?: unknown }, refusal: EngineRefusal, id?: string) => void;

/**
 * Says that a picked connection cannot be opened and why. An administrator gets a button to Admin, Engines where that
 * page says what helps, in place of the sentence that names an administrator.
 */
export function useRefusedPick(isAdmin: boolean): Refuse {
  const router = useRouter();
  const { toast } = useToast();
  return useCallback(
    (connection, refusal, id) => {
      const label = isAdmin ? enginesLabel(refusal) : null;
      const sentence = isAdmin ? sentenceForAdmin(refusal) : refusal.sentence;
      toast({
        ...unavailableConnectionNotice(connection, { ...refusal, sentence }),
        variant: refusalVariant(refusal),
        ...(id === undefined ? {} : { id }),
        ...(label === null ? {} : { action: { label, onClick: () => router.push(adminSectionPath("providers")) } }),
      });
    },
    [isAdmin, router, toast],
  );
}
