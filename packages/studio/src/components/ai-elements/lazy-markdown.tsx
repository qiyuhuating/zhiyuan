import { lazy, Suspense } from "react";
import type { StreamdownProps } from "streamdown";

const MarkdownRenderer = lazy(() => import("./markdown-renderer"));

export type LazyMarkdownProps = Omit<StreamdownProps,"plugins"> & { readonly basic?: boolean };

/** Render the original text immediately, then enhance it without blocking the editor. */
export function LazyMarkdown(props: LazyMarkdownProps) {
  return (
    <Suspense fallback={<div className={props.className} style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{props.children}</div>}>
      <MarkdownRenderer {...props}/>
    </Suspense>
  );
}
