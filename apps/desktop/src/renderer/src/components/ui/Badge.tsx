import type { ComponentPropsWithRef, ReactElement } from "react";
import { cn } from "../../lib/cn";
import { BADGE_DOT_BASE, type BadgeVariantProps, badgeVariants } from "./badge.variants";

export type BadgeProps = ComponentPropsWithRef<"span"> &
  BadgeVariantProps & {
    /** 圆点的附加类名；给了才渲染圆点（§5.7：图标不单独承载语义，必须配文字）。 */
    readonly dotClassName?: string;
  };

/** 徽章骨架（设计系统 §5.7）。所有徽章共用这一实现，只换色源。 */
export function Badge({
  className,
  tone,
  dotClassName,
  children,
  ...props
}: BadgeProps): ReactElement {
  return (
    <span className={cn(badgeVariants({ tone }), className)} {...props}>
      {dotClassName !== undefined ? (
        <span aria-hidden className={cn(BADGE_DOT_BASE, dotClassName)} />
      ) : null}
      {children}
    </span>
  );
}
