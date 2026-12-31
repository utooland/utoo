export async function consumeHmrSubscription<Result extends { type: string }>(
  subscription: AsyncIterable<Result>,
  onResult: (result: Result) => void,
  onUpdate: (result: Result) => void,
  isCurrent: () => boolean = () => true,
) {
  for await (const result of subscription) {
    if (!isCurrent()) return;
    onResult(result);
    if (result.type !== "issues" && isCurrent()) {
      onUpdate(result);
    }
  }
}
