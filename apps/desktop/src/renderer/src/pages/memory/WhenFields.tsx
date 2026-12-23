import { MEMORY_FIXED_MOMENTS, type MemoryEntry } from "@ff-pane/shared";
import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Field, Input } from "../../components/ui/Input";
import { MEMORY_TASK_TYPES, type MemoryWhenForm, whenFormOf } from "./memory-view";

function toggle<T>(list: readonly T[], item: T, on: boolean): T[] {
  return on ? [...new Set([...list, item])] : list.filter((value) => value !== item);
}

/**
 * 适用时机的一句大白话（做法固定下来计划 §2.1）：Tony 不用懂「类型」「时机」，看这句对不对就行。
 * 例：以后做 测试 类的活：派活时提醒，验收时逐条检查。
 */
export function WhenSentence({
  form,
  testId,
}: {
  readonly form: MemoryWhenForm;
  readonly testId?: string;
}): ReactElement {
  const { t } = useTranslation();
  const tools = form.tools
    .split(/[,\uFF0C\u3001\s]+/)
    .map((name) => name.trim())
    .filter((name) => name !== "");
  const parts = [
    ...(form.moments.includes("plan") ? [t("memory.sentence.plan")] : []),
    ...(form.moments.includes("assign") ? [t("memory.sentence.assign")] : []),
    ...(form.moments.includes("verdict")
      ? [t(form.level === "must" ? "memory.sentence.verdictMust" : "memory.sentence.verdict")]
      : []),
    ...tools.map((name) => t("memory.sentence.tool", { name })),
  ];
  const scope =
    form.types.length > 0
      ? t("memory.sentence.types", {
          types: form.types
            .map((type) => t(`memory.typeName.${type}`))
            .join(t("memory.sentence.or")),
        })
      : t("memory.sentence.allTypes");
  return (
    <p className="text-sm text-fg" data-testid={testId}>
      {parts.length === 0
        ? t("memory.sentence.none")
        : t("memory.sentence.full", { scope, parts: parts.join(t("memory.sentence.comma")) })}
    </p>
  );
}

/** 条目上的那句话。 */
export function EntryWhenSentence({ entry }: { readonly entry: MemoryEntry }): ReactElement {
  return <WhenSentence form={whenFormOf(entry)} testId="memory-entry-when" />;
}

/** 「改」展开后的勾选框：时机、任务类型、沙盒外程序、强度。 */
export function WhenFields({
  value,
  onChange,
}: {
  readonly value: MemoryWhenForm;
  readonly onChange: (next: MemoryWhenForm) => void;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-3 rounded-md border border-border p-3">
      <Field
        htmlFor="memory-moment-plan"
        label={t("memory.when.moments")}
        hint={t("memory.when.momentsHint")}
      >
        <div className="flex flex-wrap gap-3">
          {MEMORY_FIXED_MOMENTS.map((moment) => (
            <label key={moment} className="flex items-center gap-1.5 text-sm text-fg">
              <input
                type="checkbox"
                id={`memory-moment-${moment}`}
                data-testid={`memory-moment-${moment}`}
                checked={value.moments.includes(moment)}
                onChange={(event) =>
                  onChange({
                    ...value,
                    moments: toggle(value.moments, moment, event.target.checked),
                  })
                }
              />
              {t(`memory.when.moment.${moment}`)}
            </label>
          ))}
        </div>
      </Field>
      <Field
        htmlFor="memory-type-FEAT"
        label={t("memory.when.types")}
        hint={t("memory.when.typesHint")}
      >
        <div className="flex flex-wrap gap-3">
          {MEMORY_TASK_TYPES.map((type) => (
            <label key={type} className="flex items-center gap-1.5 text-sm text-fg">
              <input
                type="checkbox"
                id={`memory-type-${type}`}
                data-testid={`memory-type-${type}`}
                checked={value.types.includes(type)}
                onChange={(event) =>
                  onChange({ ...value, types: toggle(value.types, type, event.target.checked) })
                }
              />
              {t(`memory.typeName.${type}`)}
            </label>
          ))}
        </div>
      </Field>
      <Field
        htmlFor="memory-tools"
        label={t("memory.when.tools")}
        hint={t("memory.when.toolsHint")}
      >
        <Input
          id="memory-tools"
          value={value.tools}
          onChange={(e) => onChange({ ...value, tools: e.target.value })}
        />
      </Field>
      <Field htmlFor="memory-level" label={t("memory.when.level")}>
        <select
          id="memory-level"
          className="h-7 rounded-md border border-border bg-surface px-2 text-sm text-fg"
          value={value.level}
          onChange={(e) =>
            onChange({ ...value, level: e.target.value === "must" ? "must" : "remind" })
          }
        >
          <option value="remind">{t("memory.when.levelValue.remind")}</option>
          <option value="must">{t("memory.when.levelValue.must")}</option>
        </select>
      </Field>
    </div>
  );
}
