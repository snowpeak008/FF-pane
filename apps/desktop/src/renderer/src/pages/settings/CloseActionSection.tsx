import { resolveWindowCloseAction, WINDOW_CLOSE_ACTIONS } from "@ff-pane/shared";
import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { InlineLoading } from "../../components/states/LoadingState";
import { inputVariants } from "../../components/ui/input.variants";
import { invokeQuery, queryData } from "../../ipc/query";
import { useInvokeQuery } from "../../ipc/useInvokeQuery";
import { cn } from "../../lib/cn";
import { SettingRow } from "./SettingRow";

/** 点右上角 X 时：每次问、最小化到托盘、退出。托盘只在 Windows 上有，别的系统不显示这块。 */
export function CloseActionSection(): ReactElement | null {
  const { t } = useTranslation();
  const { state, refetch } = useInvokeQuery("config:get");
  const config = queryData(state);
  if (!navigator.userAgent.includes("Windows")) {
    return null;
  }

  const onChange = async (value: string): Promise<void> => {
    const settled = await invokeQuery("config:update", {
      windowCloseAction: resolveWindowCloseAction(value),
    });
    if (settled.status === "error") {
      toast.error(t("settings.closeAction.error"), { description: settled.error.message });
      return;
    }
    refetch();
  };

  return (
    <section className="flex flex-col gap-1">
      <h2 className="text-sm font-medium text-fg">{t("settings.closeAction.title")}</h2>
      <SettingRow
        htmlFor="setting-close-action"
        label={t("settings.closeAction.label")}
        description={t("settings.closeAction.hint")}
      >
        {config === undefined ? (
          <InlineLoading />
        ) : (
          <select
            id="setting-close-action"
            className={cn(inputVariants({}), "w-48 cursor-pointer")}
            value={resolveWindowCloseAction(config.windowCloseAction)}
            onChange={(event) => void onChange(event.target.value)}
          >
            {WINDOW_CLOSE_ACTIONS.map((action) => (
              <option key={action} value={action}>
                {t(`settings.closeAction.options.${action}`)}
              </option>
            ))}
          </select>
        )}
      </SettingRow>
    </section>
  );
}
