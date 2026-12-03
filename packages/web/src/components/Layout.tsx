import { AppShell } from '../shell/AppShell';
import { ShellRuntime } from '../shell/ShellRuntime';

export function Layout() {
  return (
    <ShellRuntime>
      <AppShell />
    </ShellRuntime>
  );
}
