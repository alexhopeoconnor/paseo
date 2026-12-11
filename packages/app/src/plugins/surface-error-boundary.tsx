import { useCallback, type ReactNode } from "react";
import { Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { RenderErrorBoundary } from "@/components/render-error-boundary";

const surfaceKeys = new WeakMap<object, number>();
let nextSurfaceKey = 0;
function surfaceKey(value: object): number {
  let key = surfaceKeys.get(value);
  if (key === undefined) {
    key = ++nextSurfaceKey;
    surfaceKeys.set(value, key);
  }
  return key;
}

/** Attribute ownership follows both the installation and actual contributed component. */
export function pluginSurfaceKey(lifetime: object, Surface: object): string {
  return `${surfaceKey(lifetime)}:${surfaceKey(Surface)}`;
}

interface SurfaceErrorBoundaryProps {
  children: ReactNode;
  installation: object;
  resetKey?: unknown;
  Surface: unknown;
  renderError?(error: string): ReactNode;
  onError?(): void;
}

export function SurfaceErrorBoundary({
  children,
  installation,
  resetKey,
  Surface,
  renderError,
  onError,
}: SurfaceErrorBoundaryProps) {
  const handleError = useCallback(
    (error: unknown, componentStack: string | null | undefined) => {
      warnSurfaceRenderFailed(error, componentStack);
      onError?.();
    },
    [onError],
  );
  return (
    <RenderErrorBoundary
      resetKeys={[installation, resetKey, Surface]}
      onError={handleError}
      renderError={renderError ?? renderPluginFailed}
    >
      {children}
    </RenderErrorBoundary>
  );
}

function renderPluginFailed(error: string) {
  return <Text style={styles.errorText}>Plugin failed: {error}</Text>;
}

function warnSurfaceRenderFailed(error: unknown, componentStack: string | null | undefined): void {
  console.warn("[Plugins] Surface render failed", error, componentStack);
}

const styles = StyleSheet.create((theme) => ({
  errorText: {
    color: theme.colors.statusDanger,
    padding: theme.spacing[4],
  },
}));
