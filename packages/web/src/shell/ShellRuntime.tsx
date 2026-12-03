import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { CommandPalette } from '../components/CommandPalette';
import { Toaster } from '../components/Toaster';
import { useApp, useEvents } from '../lib/store';
import { systemPollMs, useShellData, type ShellState } from './useShellData';

const ShellContext = createContext<ShellState | null>(null);

export function useShell(): ShellState {
  const ctx = useContext(ShellContext);
  if (!ctx) {
    throw new Error('useShell() 必须在 <ShellRuntime> 内部使用');
  }
  return ctx;
}

export function ShellRuntime({ children }: { children: ReactNode }) {
  const connect = useEvents((s) => s.connect);
  const disconnect = useEvents((s) => s.disconnect);
  const socketStatus = useEvents((s) => s.status);
  const refreshSystem = useApp((s) => s.refreshSystem);
  const refreshTraders = useApp((s) => s.refreshTraders);
  const [paletteOpen, setPaletteOpen] = useState(false);

  useEffect(() => {
    connect();
    return () => {
      disconnect();
    };
  }, [connect, disconnect]);

  const pollMs = systemPollMs(socketStatus === 'open');

  useEffect(() => {
    void refreshSystem();
    void refreshTraders();
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void refreshSystem();
      void refreshTraders();
    }, pollMs);
    return () => window.clearInterval(timer);
  }, [pollMs, refreshSystem, refreshTraders]);

  const data = useShellData();
  const shell = useMemo<ShellState>(
    () => ({ ...data, openPalette: () => setPaletteOpen(true) }),
    [data],
  );

  return (
    <ShellContext.Provider value={shell}>
      {children}
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
      <Toaster />
    </ShellContext.Provider>
  );
}
