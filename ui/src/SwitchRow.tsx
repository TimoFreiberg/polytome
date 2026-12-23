import { Show } from "solid-js";

export function SwitchRow(p: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
  attrs?: Record<string, string | undefined>;
}) {
  const toggle = () => {
    if (p.disabled) return;
    p.onChange(!p.checked);
  };
  return (
    <div
      class="settings-switch-row"
      classList={{ disabled: !!p.disabled }}
      onClick={toggle}
    >
      <div class="settings-switch-text">
        <span class="settings-switch-label">{p.label}</span>
        <Show when={p.description}>
          <small class="settings-switch-desc">{p.description}</small>
        </Show>
      </div>
      <button
        type="button"
        role="switch"
        class="pt-switch"
        classList={{ checked: p.checked }}
        aria-checked={p.checked}
        aria-label={p.label}
        disabled={p.disabled}
        {...(p.attrs ?? {})}
        onClick={(e) => {
          e.stopPropagation();
          toggle();
        }}
      >
        <span class="pt-switch-thumb" aria-hidden="true" />
      </button>
    </div>
  );
}
