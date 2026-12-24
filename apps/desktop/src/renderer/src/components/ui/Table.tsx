import type { ComponentPropsWithRef, ReactElement } from "react";
import { cn } from "../../lib/cn";
import {
  TABLE_HEAD_CLASS,
  type TableCellVariantProps,
  type TableRowVariantProps,
  tableCellVariants,
  tableRowVariants,
} from "./table.variants";

export type TableProps = ComponentPropsWithRef<"table">;

/**
 * 表格基元（设计系统 §5.6）。禁止斑马纹与竖向网格线；
 * 超过 200 行必须由调用方虚拟化（那时改用 ListRow 手搭行）。
 */
export function Table({ className, ...props }: TableProps): ReactElement {
  return <table className={cn("w-full border-collapse text-sm text-fg", className)} {...props} />;
}

export type TableSectionProps = ComponentPropsWithRef<"thead">;

/** 表头容器：sticky 定位由 TableHead 的类名承担。 */
export function TableHeader({ className, ...props }: TableSectionProps): ReactElement {
  return <thead className={cn("[&_tr]:border-b [&_tr]:border-border", className)} {...props} />;
}

export function TableBody({ className, ...props }: ComponentPropsWithRef<"tbody">): ReactElement {
  return <tbody className={className} {...props} />;
}

export type TableHeadProps = ComponentPropsWithRef<"th">;

/** 表头单元格：sticky top-0 + 凹陷底色 + 28px 行高。 */
export function TableHead({ className, scope = "col", ...props }: TableHeadProps): ReactElement {
  return <th scope={scope} className={cn(TABLE_HEAD_CLASS, className)} {...props} />;
}

export type TableRowProps = ComponentPropsWithRef<"tr"> & TableRowVariantProps;

/** 数据行：hover 换底、选中加左边条；行内操作默认隐藏（ROW_ACTIONS_CLASS）。 */
export function TableRow({
  className,
  density,
  interactive,
  selected,
  ...props
}: TableRowProps): ReactElement {
  return (
    <tr
      className={cn(tableRowVariants({ density, interactive, selected }), className)}
      aria-selected={selected === true ? true : undefined}
      {...props}
    />
  );
}

export type TableCellProps = ComponentPropsWithRef<"td"> & TableCellVariantProps;

export function TableCell({
  className,
  align,
  mono,
  truncate,
  ...props
}: TableCellProps): ReactElement {
  return <td className={cn(tableCellVariants({ align, mono, truncate }), className)} {...props} />;
}
