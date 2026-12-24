import type { ComponentPropsWithRef, ReactElement } from "react";
import { cn } from "../../lib/cn";
import { type CardVariantProps, cardVariants } from "./card.variants";

export type CardProps = ComponentPropsWithRef<"div"> & CardVariantProps;

/**
 * 卡片 / 面板（设计系统 §5.3）。无阴影、无渐变，层级靠 surface 色阶 + 1px 边框。
 * 需要整卡可点时用 CardButton，而不是给 div 加 onClick（§5.3 要求键盘可达）。
 */
export function Card({
  className,
  padding,
  interactive,
  selected,
  ...props
}: CardProps): ReactElement {
  return (
    <div className={cn(cardVariants({ padding, interactive, selected }), className)} {...props} />
  );
}

export type CardButtonProps = ComponentPropsWithRef<"button"> & CardVariantProps;

/** 可点击卡片：本体是 <button>，天然可聚焦、可回车触发。 */
export function CardButton({
  className,
  padding,
  selected,
  type = "button",
  ...props
}: CardButtonProps): ReactElement {
  return (
    <button
      type={type}
      className={cn(cardVariants({ padding, selected, interactive: true }), "text-left", className)}
      {...props}
    />
  );
}
