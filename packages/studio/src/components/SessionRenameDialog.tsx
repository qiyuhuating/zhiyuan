import { tr } from "../lib/app-language";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";

export default function SessionRenameDialog({value,onChange,onCancel,onConfirm}: {
  readonly value: string;
  readonly onChange: (value:string)=>void;
  readonly onCancel: ()=>void;
  readonly onConfirm: ()=>void;
}) {
  return (
      <Dialog
        open={true}
        onOpenChange={(open) => {
          if (!open) {
            onCancel();
          }
        }}
      >
        <DialogContent
          showCloseButton={false}
          className="sm:max-w-[360px] p-4 gap-3"
        >
          <DialogHeader className="space-y-0 gap-0">
            <DialogTitle className="font-sans text-sm font-medium">{tr("重命名会话", "Rename Session")}</DialogTitle>
          </DialogHeader>
          <input
            id="session-rename-input"
            autoFocus
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void onConfirm();
              }
            }}
            placeholder={tr("输入新标题", "Enter a new title")}
            className="w-full rounded-md border border-border/60 bg-background px-3 py-1.5 text-sm outline-none focus:border-border"
          />
          <DialogFooter className="gap-1 sm:gap-1">
            <button
              type="button"
              onClick={() => {
                onCancel();
              }}
              className="px-3 py-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
            >
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              onClick={() => void onConfirm()}
              disabled={!value.trim()}
              className="px-3 py-1 text-xs font-medium rounded-md bg-foreground text-background hover:opacity-90 transition-opacity disabled:opacity-30"
            >
              {tr("保存", "Save")}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
  );
}
