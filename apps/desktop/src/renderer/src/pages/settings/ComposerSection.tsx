import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { useComposerStore } from "../../composer/store";
import { SettingRow } from "./SettingRow";

/** 独立输入框：AI 窗口的终端下面默认显不显示。单个窗口可以自己收起或展开。 */
export function ComposerSection(): ReactElement {
  const { t } = useTranslation();
  const defaultOpen = useComposerStore((s) => s.defaultOpen);
  const setDefaultOpen = useComposerStore((s) => s.setDefaultOpen);
  return (
    <section className="flex flex-col gap-1">
      <h2 className="text-sm font-medium text-fg">{t("settings.composer.title")}</h2>
      <SettingRow
        htmlFor="setting-composer-open"
        label={t("settings.composer.label")}
        description={t("settings.composer.hint")}
      >
        <input
          id="setting-composer-open"
          type="checkbox"
          checked={defaultOpen}
          onChange={(event) => setDefaultOpen(event.target.checked)}
        />
      </SettingRow>
    </section>
  );
}
