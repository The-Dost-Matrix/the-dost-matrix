"use client";

import { useEffect, useRef, type ReactNode } from "react";

/**
 * Zijpaneel van het kantoor.
 *
 * De inhoud blijft bewust altijd aanwezig, ook als het paneel dicht is:
 * anders zou een half getypt bericht aan de Director verdwijnen zodra je een
 * ander bureau aanklikt. Dicht betekent onzichtbaar en niet te bedienen
 * (`inert`), niet verwijderd. Verbergen gebeurt met `visibility` en niet met
 * `display: none`, zodat de chat zijn scrollpositie onderaan houdt.
 */
export function OfficeDrawer({
  open,
  title,
  subtitle,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  subtitle: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;

    const opener = document.activeElement as HTMLElement | null;
    closeButton.current?.focus();

    return () => opener?.focus?.();
  }, [open]);

  return (
    <aside
      aria-label={title}
      aria-modal="true"
      className={open ? "office-drawer office-drawer--open" : "office-drawer"}
      inert={!open}
      role="dialog"
    >
      <header className="office-drawer-header">
        <div>
          <h2>{title}</h2>
          <p>{subtitle}</p>
        </div>

        <button
          className="secondary office-drawer-close"
          onClick={onClose}
          ref={closeButton}
          type="button"
        >
          Sluiten <span aria-hidden="true">×</span>
        </button>
      </header>

      <div className="office-drawer-body">{children}</div>
    </aside>
  );
}
