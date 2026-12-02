import { useState } from "react";
import { typedNumber } from "@strut/kit/folds";
import { cn } from "@/lib/utils";

/** A number typed in a box: the text as typed while it still reads as the
 *  value ("0." stays "0."), else the value; empty is none. */
export function NumberBox(props: {
  value: number | undefined;
  onValue: (n: number | undefined) => void;
  placeholder?: string;
  prefix?: string;
  suffix?: string;
  label: string;
  className?: string;
  inputClassName?: string;
  /** Places a value read from the record is shown with: 2 for dollars. */
  decimals?: number;
}) {
  const fmt = (v: number | undefined) => (v === undefined ? "" : props.decimals !== undefined ? v.toFixed(props.decimals) : String(v));
  const [text, setText] = useState(fmt(props.value));
  const shown = typedNumber(text) === props.value ? text : fmt(props.value);
  return (
    <span className={cn("flex h-9 items-center gap-1 rounded-md border border-input bg-background px-2.5 text-sm focus-within:border-ring", props.className)}>
      {props.prefix && <span className="text-muted-foreground">{props.prefix}</span>}
      <input
        aria-label={props.label}
        inputMode="decimal"
        className={cn("w-full min-w-0 bg-transparent tabular-nums outline-none placeholder:text-muted-foreground", props.inputClassName)}
        value={shown}
        placeholder={props.placeholder}
        onChange={(e) => {
          setText(e.target.value);
          props.onValue(typedNumber(e.target.value));
        }}
      />
      {props.suffix && <span className="text-xs whitespace-nowrap text-muted-foreground">{props.suffix}</span>}
    </span>
  );
}
