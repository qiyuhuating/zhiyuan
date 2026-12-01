"use client";

import { cn } from "@/lib/utils";
import type { CSSProperties, ElementType } from "react";
import { memo } from "react";

export interface TextShimmerProps {
  children: string;
  as?: ElementType;
  className?: string;
  duration?: number;
  spread?: number;
}

export const Shimmer = memo(function Shimmer({
  children, as: Component = "p", className, duration = 2, spread = 2,
}: TextShimmerProps) {
  return (
    <Component className={cn("zhiyuan-shimmer relative inline-block bg-clip-text text-transparent", className)}
      style={{ "--shimmer-spread": children.length * spread + "px", "--shimmer-duration": duration + "s" } as CSSProperties}>
      {children}
    </Component>
  );
});
