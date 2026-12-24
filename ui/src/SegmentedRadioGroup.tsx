import { For, Show, type JSX } from "solid-js";

export interface SegmentedRadioOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly attrs?: Record<string, string | undefined>;
}

export interface SegmentedRadioGroupProps<T extends string> {
  readonly ariaLabel: string;
  readonly class?: string;
  readonly label?: JSX.Element;
  readonly options: readonly SegmentedRadioOption<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
}

export function SegmentedRadioGroup<T extends string>(
  p: SegmentedRadioGroupProps<T>,
) {
  let groupEl: HTMLDivElement | undefined;

  function selectByIndex(nextIdx: number) {
    const opt = p.options[nextIdx];
    if (!opt) return;
    if (opt.value !== p.value) {
      p.onChange(opt.value);
    }
    const buttons = groupEl?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    buttons?.[nextIdx]?.focus({ preventScroll: true });
  }

  function onOptionKeyDown(idx: number, e: KeyboardEvent) {
    const count = p.options.length;
    if (count === 0) return;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      selectByIndex((idx + 1) % count);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      selectByIndex((idx - 1 + count) % count);
    } else if (e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      selectByIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      e.stopPropagation();
      selectByIndex(count - 1);
    }
  }

  return (
    <div
      ref={groupEl}
      class={p.class ?? "row theme-variant-bar"}
      role="radiogroup"
      aria-label={p.ariaLabel}
    >
      <Show when={p.label}>{p.label}</Show>
      <For each={p.options}>
        {(opt, idx) => {
          const isChecked = () => p.value === opt.value;
          return (
            <button
              type="button"
              role="radio"
              aria-checked={isChecked()}
              tabIndex={isChecked() ? 0 : -1}
              classList={{ chosen: isChecked() }}
              {...(opt.attrs ?? {})}
              onClick={() => p.onChange(opt.value)}
              on:keydown={(e) => onOptionKeyDown(idx(), e)}
            >
              {opt.label}
            </button>
          );
        }}
      </For>
    </div>
  );
}
