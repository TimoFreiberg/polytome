export function Spinner() {
  return <span class="spinner" aria-hidden="true" />;
}

export function SteerIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 13V9a4 4 0 0 1 4-4h6" />
      <path d="M10 2l3 3-3 3" />
    </svg>
  );
}

export function StopIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x="2" y="2" width="8" height="8" rx="1.5" />
    </svg>
  );
}
