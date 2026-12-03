import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { TOOLBAR_END_ID, TOOLBAR_START_ID } from './ids';

export { TOOLBAR_END_ID, TOOLBAR_START_ID };

interface PortalTargets {
  start: HTMLElement | null;
  end: HTMLElement | null;
}

export function PageActions({
  start,
  end,
}: {
  start?: ReactNode;
  end?: ReactNode;
}) {
  const [targets, setTargets] = useState<PortalTargets>({ start: null, end: null });

  useEffect(() => {
    const resolve = () => {
      setTargets({
        start: document.getElementById(TOOLBAR_START_ID),
        end: document.getElementById(TOOLBAR_END_ID),
      });
    };
    const frame = window.requestAnimationFrame(resolve);
    return () => window.cancelAnimationFrame(frame);
  }, []);

  if (!start && !end) return null;

  const canPortal =
    (!start || targets.start !== null) && (!end || targets.end !== null);

  if (!canPortal) {
    return (
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">{start}</div>
        <div className="flex flex-wrap items-center gap-2">{end}</div>
      </div>
    );
  }

  return (
    <>
      {start && targets.start ? createPortal(start, targets.start) : null}
      {end && targets.end ? createPortal(end, targets.end) : null}
    </>
  );
}
