import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react";
import { X } from "lucide-react";
import { useT } from "./ui";

// An open native dialog makes buttons outside it inert, including Retry.
export const AlertHost = createContext<
  (host: HTMLDialogElement | null) => void
>(() => {});

export function useModal() {
  const register = useContext(AlertHost);
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    register(dialog);
    dialog
      .querySelector<HTMLInputElement>("input[type=text]")
      ?.focus({ preventScroll: true });
    return () => {
      register(null);
      dialog.close();
    };
  }, [register]);
  return ref;
}

export function LibraryDialog({
  title,
  close,
  children,
  busy = false,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  busy?: boolean;
}) {
  const t = useT();
  const ref = useModal();
  return (
    <dialog
      ref={ref}
      aria-busy={busy}
      aria-labelledby="library-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
      onClick={(e) => {
        if (e.target === ref.current && !busy) close();
      }}
    >
      <div className="dialogIn">
        <div className="modalhead">
          <h2 id="library-title">{t(title)}</h2>
          <button
            className="round soft"
            disabled={busy}
            aria-label={t("Close")}
            onClick={close}
          >
            <X />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
