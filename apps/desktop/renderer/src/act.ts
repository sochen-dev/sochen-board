/** Acting on a Needs-you item: a passkey first when the action is risky, then the main process does it. */
import { useCallback } from "react";
import { api, isError, type NeedItem } from "./api";
import { useConfirm } from "./Confirm";
import { useAction } from "./ui";

export function useAct() {
  const confirm = useConfirm();
  const { run, error, busy, setError } = useAction();
  const act = useCallback(
    async (item: NeedItem, action: NeedItem["actions"][number], text?: string) => {
      let proof;
      if (action.risky) {
        try {
          proof = await confirm(item.source === "run" ? { action: "runApprove", id: item.id, step: item.step } : { action: "merge", id: item.id });
        } catch (err) {
          setError((err as Error).message);
          return false;
        }
        if (!proof) return false;
      }
      const result = await run(api().act(item.key, action.id, { text, proof, option: action.option }));
      return !isError(result);
    },
    [confirm, run, setError],
  );
  return { act, error, busy };
}
