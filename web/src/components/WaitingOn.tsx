/** What a waiting run or a parked step waits on. */
export function WaitingOn(props: { on: readonly string[] | undefined }) {
  return <>{props.on?.length ? props.on.join(", ") : "something outside the run"}</>;
}
