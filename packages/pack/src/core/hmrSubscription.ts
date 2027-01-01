export async function consumeHmrSubscription<Result extends { type: string }>(
  subscription: AsyncIterable<Result>,
  onResult: (result: Result) => void,
  onUpdate: (result: Result) => void,
) {
  for await (const result of subscription) {
    onResult(result);
    if (result.type !== "issues") {
      onUpdate(result);
    }
    // The browser drops this resource without sending an unsubscribe.
    if (result.type === "notFound") return;
  }
}
