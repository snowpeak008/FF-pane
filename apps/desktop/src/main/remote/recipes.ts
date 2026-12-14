/**
 * 远程主机：B 的主人登记的「做法」（七-2 第 2 步，docs/远程多平台与联机方式计划.md §9.2、§9.4）。
 *
 * 2.2.2 的「沙盒外能跑的程序」只登记程序名，参数由 AI 随便填；Unity 不够（AI 可以不传 -smokeUserDirectory，
 * 覆盖用户真实的存档）。远程项目改成登记做法：程序、固定参数（AI 改不了、去不掉）、AI 能填的参数
 * （每个有格式）、锁、内存前提、最长时间、保护的目录。做法存在 B 上，A 和 AI 都改不了。
 *
 * 这里只有纯函数：模板、核对做法、按做法和 AI 填的值拼出参数数组、保护目录的样子。跑在 recipe-runner.ts。
 */

import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

/** AI 能填的一个参数。 */
export interface RecipeParam {
  /** AI 用这个名字填（字母、数字、下划线）。 */
  readonly name: string;
  /** 放在值前面的开关，比如 `-testFilter`；空的就只放值。 */
  readonly flag: string;
  /** 值的格式（正则，整个值都要对上）。 */
  readonly pattern: string;
  readonly required?: boolean;
  /** 给 AI 看的说明。 */
  readonly description?: string;
}

export interface Recipe {
  readonly id: string;
  readonly name: string;
  /** 程序的完整路径。 */
  readonly program: string;
  /** 固定参数，一项一个；可以用 {项目}、{任务目录}。 */
  readonly args: readonly string[];
  readonly params: readonly RecipeParam[];
  /** 要先拿到的锁（同一台 B 上同名的锁一次一个，比如 unity）。 */
  readonly lock?: string;
  /** 可用内存至少多少 GB 才跑。 */
  readonly minFreeMemoryGb?: number;
  /** 最长跑多久（分钟），到点结束整个进程树。 */
  readonly maxMinutes: number;
  /** 保护的目录：跑之前记下样子，跑的时候和跑完核对，变了就停。 */
  readonly protectedDirs: readonly string[];
  /**
   * 结束标记（§15.2）：程序自己跑完时一定会写到输出或任务目录里日志的一句话。
   * 程序退出了却没看到它，就认成「被外部结束」（B 的主人在 FF-pane 外面关了它）。不写就不认。
   */
  readonly endMarker?: string;
  /**
   * 带界面（十，§15.2）：会开窗口、抢屏幕的程序（有界面的 Unity 拍图）。有人在远程桌面上操作这台电脑
   * （30 秒内有输入）时先不开，回「用户正在操作」；命令行的做法照常跑。
   */
  readonly gui?: boolean;
  /**
   * 截窗口（十二，§9.4）：AI 用这个做法能截的窗口，按标题里包含的字认（不分大小写）。
   * 只截对得上的那一个窗口，不截整个屏幕。不写就不能截。
   */
  readonly captureWindow?: string;
  /** 上次碰了保护的目录：B 的主人点「我看过了」之前这个做法不能再用。 */
  readonly needsReview?: {
    readonly at: number;
    readonly runId: string;
    readonly changed: readonly string[];
  };
}

export const RECIPE_MAX_MINUTES = 24 * 60;
const RECIPE_ID = /^r-[a-z0-9-]{3,40}$/;
const PARAM_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const LOCK_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function isRecipeId(value: unknown): value is string {
  return typeof value === "string" && RECIPE_ID.test(value);
}

export function newRecipeId(now: number): string {
  return `r-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Unity 编辑器在哪（八：按系统给，B 的主人把尖括号那段换成本机的）。 */
export function unityProgramFor(platform: NodeJS.Platform): string {
  if (platform === "darwin") {
    return "/Applications/Unity/Hub/Editor/<版本>/Unity.app/Contents/MacOS/Unity";
  }
  if (platform === "linux") {
    return "/home/<用户名>/Unity/Hub/Editor/<版本>/Editor/Unity";
  }
  return "C:\\Program Files\\Unity\\Hub\\Editor\\<版本>\\Editor\\Unity.exe";
}

type RecipeTemplate = Omit<Recipe, "id"> & { readonly template: string };

/** 现成的模板（§9.2；八：按系统给路径和出包平台）：B 的主人填好路径就能用。 */
export function recipeTemplates(platform: NodeJS.Platform): readonly RecipeTemplate[] {
  const unity = unityProgramFor(platform);
  const sep = platform === "win32" ? "\\" : "/";
  const inTask = (rest: string): string => `{任务目录}${sep}${rest.replace(/\//g, sep)}`;
  const build: readonly string[] =
    platform === "darwin"
      ? ["-buildOSXUniversalPlayer", inTask("build/Game.app")]
      : platform === "linux"
        ? ["-buildLinux64Player", inTask("build/Game.x86_64")]
        : ["-buildWindows64Player", inTask("build/Game.exe")];
  return [
    {
      template: "unity-editmode-tests",
      name: "Unity 跑 EditMode 测试",
      program: unity,
      args: [
        "-batchmode",
        "-noaudio",
        "-projectPath",
        "{项目}",
        "-runTests",
        "-testPlatform",
        "EditMode",
        "-smokeUserDirectory",
        inTask("user"),
        "-testResults",
        inTask("results.xml"),
        "-perfTestResults",
        inTask("perf.xml"),
        "-logFile",
        inTask("unity.log"),
      ],
      params: [
        {
          name: "testFilter",
          flag: "-testFilter",
          pattern: "[A-Za-z0-9._]{1,200}",
          description: "只跑名字对得上的测试（字母、数字、点、下划线）",
        },
      ],
      lock: "unity",
      minFreeMemoryGb: 8,
      maxMinutes: 60,
      protectedDirs: [],
    },
    {
      template: "unity-build",
      name: "Unity 出包",
      program: unity,
      args: [
        "-batchmode",
        "-noaudio",
        "-quit",
        "-projectPath",
        "{项目}",
        "-smokeUserDirectory",
        inTask("user"),
        ...build,
        "-logFile",
        inTask("unity.log"),
      ],
      params: [],
      lock: "unity",
      minFreeMemoryGb: 8,
      maxMinutes: 120,
      protectedDirs: [],
    },
    {
      template: "unity-capture",
      name: "Unity 有界面拍图",
      gui: true,
      // Unity 编辑器的标题是「场景 - 项目 - 平台 - Unity 2022.3……」；Unity Hub 的标题对不上
      captureWindow: "- Unity",
      program: unity,
      args: [
        "-noaudio",
        "-projectPath",
        "{项目}",
        "-smokeUserDirectory",
        inTask("user"),
        "-captureDir",
        inTask("shots"),
        "-logFile",
        inTask("unity.log"),
      ],
      params: [
        {
          name: "executeMethod",
          flag: "-executeMethod",
          pattern: "[A-Za-z0-9_.]{1,200}",
          required: true,
          description: "项目里拍图的编辑器方法（类名.方法名），图写进 -captureDir",
        },
      ],
      lock: "unity",
      minFreeMemoryGb: 8,
      maxMinutes: 30,
      protectedDirs: [],
    },
  ];
}

/** 本机的模板。 */
export const RECIPE_TEMPLATES: readonly RecipeTemplate[] = recipeTemplates(process.platform);

/** 核对一个做法（B 的主人保存时）。回错误说明，没问题回 undefined。 */
export function recipeError(recipe: Recipe): string | undefined {
  if (!isRecipeId(recipe.id)) {
    return "做法编号不对";
  }
  if (recipe.name.trim() === "" || recipe.name.length > 80) {
    return "名字不能空，最长 80 个字";
  }
  if (!isAbsolute(recipe.program) || recipe.program.includes("<")) {
    return "程序要写完整路径（模板里尖括号那段换成本机的）";
  }
  if (recipe.args.length > 100 || recipe.args.some((a) => a.length > 1000)) {
    return "固定参数太多或太长";
  }
  if (recipe.params.length > 20) {
    return "AI 能填的参数最多 20 个";
  }
  const names = new Set<string>();
  for (const param of recipe.params) {
    if (!PARAM_NAME.test(param.name) || names.has(param.name)) {
      return `参数名不对或重复：${param.name}（字母开头，字母、数字、下划线）`;
    }
    names.add(param.name);
    if (param.flag !== "" && !/^-{1,2}[A-Za-z][A-Za-z0-9_-]{0,60}$/.test(param.flag)) {
      return `参数 ${param.name} 的开关不对（像 -testFilter 这样）`;
    }
    try {
      new RegExp(`^(?:${param.pattern})$`);
    } catch {
      return `参数 ${param.name} 的格式不是正则`;
    }
    if (param.pattern.trim() === "" || param.pattern.length > 300) {
      return `参数 ${param.name} 要写格式`;
    }
  }
  if (recipe.lock !== undefined && !LOCK_NAME.test(recipe.lock)) {
    return "锁的名字只能是小写字母、数字、减号";
  }
  if (
    recipe.minFreeMemoryGb !== undefined &&
    (!Number.isFinite(recipe.minFreeMemoryGb) ||
      recipe.minFreeMemoryGb < 0 ||
      recipe.minFreeMemoryGb > 1024)
  ) {
    return "内存前提要在 0 到 1024 GB 之间";
  }
  if (
    !Number.isInteger(recipe.maxMinutes) ||
    recipe.maxMinutes < 1 ||
    recipe.maxMinutes > RECIPE_MAX_MINUTES
  ) {
    return `最长时间要在 1 到 ${RECIPE_MAX_MINUTES} 分钟之间`;
  }
  if (recipe.protectedDirs.some((dir) => !isAbsolute(dir))) {
    return "保护的目录要写完整路径";
  }
  if (
    recipe.endMarker !== undefined &&
    (recipe.endMarker.trim() === "" || recipe.endMarker.length > 200)
  ) {
    return "结束标记最长 200 个字";
  }
  if (
    recipe.captureWindow !== undefined &&
    (recipe.captureWindow.trim().length < 2 || recipe.captureWindow.length > 200)
  ) {
    return "截窗口写窗口标题里包含的字，2 到 200 个字";
  }
  return undefined;
}

/** 读回存的做法（坏的丢掉）。 */
export function parseRecipes(raw: unknown): readonly Recipe[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .map(coerceRecipe)
    .filter((r): r is Recipe => r !== undefined && recipeError(r) === undefined);
}

/** 把界面或文件给的东西整理成做法的样子（不核对，核对用 recipeError）。 */
export function coerceRecipe(item: unknown): Recipe | undefined {
  if (typeof item !== "object" || item === null) {
    return undefined;
  }
  const r = item as Record<string, unknown>;
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  const params = Array.isArray(r["params"])
    ? r["params"].flatMap((p): RecipeParam[] => {
        if (typeof p !== "object" || p === null) {
          return [];
        }
        const q = p as Record<string, unknown>;
        return typeof q["name"] === "string" && typeof q["pattern"] === "string"
          ? [
              {
                name: q["name"],
                flag: typeof q["flag"] === "string" ? q["flag"] : "",
                pattern: q["pattern"],
                ...(q["required"] === true ? { required: true } : {}),
                ...(typeof q["description"] === "string" ? { description: q["description"] } : {}),
              },
            ]
          : [];
      })
    : [];
  const review = r["needsReview"] as Record<string, unknown> | undefined;
  const recipe: Recipe = {
    id: typeof r["id"] === "string" ? r["id"] : "",
    name: typeof r["name"] === "string" ? r["name"] : "",
    program: typeof r["program"] === "string" ? r["program"] : "",
    args: strings(r["args"]),
    params,
    ...(typeof r["lock"] === "string" && r["lock"] !== "" ? { lock: r["lock"] } : {}),
    ...(typeof r["minFreeMemoryGb"] === "number" ? { minFreeMemoryGb: r["minFreeMemoryGb"] } : {}),
    maxMinutes: typeof r["maxMinutes"] === "number" ? r["maxMinutes"] : 60,
    protectedDirs: strings(r["protectedDirs"]),
    ...(typeof r["endMarker"] === "string" && r["endMarker"].trim() !== ""
      ? { endMarker: r["endMarker"] }
      : {}),
    ...(r["gui"] === true ? { gui: true } : {}),
    ...(typeof r["captureWindow"] === "string" && r["captureWindow"].trim() !== ""
      ? { captureWindow: r["captureWindow"].trim() }
      : {}),
    ...(typeof review === "object" &&
    review !== null &&
    typeof review["at"] === "number" &&
    typeof review["runId"] === "string"
      ? {
          needsReview: {
            at: review["at"],
            runId: review["runId"],
            changed: strings(review["changed"]).slice(0, 50),
          },
        }
      : {}),
  };
  return recipe;
}

/** 在一个项目的做法里按名字或编号找（名字不分大小写）。 */
export function findRecipe(recipes: readonly Recipe[], wanted: string): Recipe | undefined {
  const key = wanted.trim().toLowerCase();
  return recipes.find((r) => r.id === wanted.trim() || r.name.trim().toLowerCase() === key);
}

/**
 * 按做法拼参数：固定参数原样（换掉 {项目}、{任务目录}），再接 AI 填的（每个先核对格式）。
 * 不经 shell，参数是数组，值里有 `;`、`&` 也只是普通字符。
 */
export function buildRecipeArgs(
  recipe: Recipe,
  values: Readonly<Record<string, unknown>>,
  places: { readonly project: string; readonly taskDir: string },
):
  | { readonly ok: true; readonly args: readonly string[] }
  | { readonly ok: false; readonly error: string } {
  const known = new Set(recipe.params.map((p) => p.name));
  const extra = Object.keys(values).filter((key) => !known.has(key));
  if (extra.length > 0) {
    return {
      ok: false,
      error: `这个做法没有这些参数：${extra.join("、")}。能填的：${
        recipe.params.map((p) => p.name).join("、") || "（没有）"
      }`,
    };
  }
  const fill = (arg: string): string =>
    arg
      .replaceAll("{项目}", places.project)
      .replaceAll("{project}", places.project)
      .replaceAll("{任务目录}", places.taskDir)
      .replaceAll("{taskDir}", places.taskDir);
  const args = recipe.args.map(fill);
  for (const param of recipe.params) {
    const value = values[param.name];
    if (value === undefined || value === "") {
      if (param.required === true) {
        return {
          ok: false,
          error: `要填参数 ${param.name}${param.description !== undefined ? `（${param.description}）` : ""}`,
        };
      }
      continue;
    }
    if (typeof value !== "string" || !new RegExp(`^(?:${param.pattern})$`).test(value)) {
      return {
        ok: false,
        error: `参数 ${param.name} 的格式不对：要对上 ${param.pattern}${
          param.description !== undefined ? `（${param.description}）` : ""
        }`,
      };
    }
    if (param.flag !== "") {
      args.push(param.flag);
    }
    args.push(value);
  }
  return { ok: true, args };
}

/** 保护目录的样子：每个文件的相对路径、大小、修改时间。 */
export type DirShape = ReadonlyMap<string, string>;

const SHAPE_MAX_FILES = 20_000;

export async function dirShape(dir: string): Promise<DirShape> {
  const shape = new Map<string, string>();
  const walk = async (current: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(current);
    } catch {
      return;
    }
    for (const name of names) {
      if (shape.size >= SHAPE_MAX_FILES) {
        return;
      }
      const full = join(current, name);
      const info = await lstat(full).catch(() => undefined);
      if (info === undefined) {
        continue;
      }
      if (info.isDirectory()) {
        await walk(full);
      } else {
        shape.set(relative(dir, full), `${info.size}|${Math.round(info.mtimeMs)}`);
      }
    }
  };
  await walk(dir);
  return shape;
}

/** 两个样子比：哪些文件变了（新的、没了的、改了的）。 */
export function shapeChanges(before: DirShape, after: DirShape): readonly string[] {
  const changed: string[] = [];
  for (const [path, value] of after) {
    if (before.get(path) !== value) {
      changed.push(path);
    }
  }
  for (const path of before.keys()) {
    if (!after.has(path)) {
      changed.push(path);
    }
  }
  return changed;
}
