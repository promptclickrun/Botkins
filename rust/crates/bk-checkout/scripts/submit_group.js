function submitGroup(buttons, equivalent) {
  if (buttons.length < 2) return { buttons, shared: null };
  // Payment options ("Pay with two cards", "Pay later") are already excluded by
  // orderAction. Any remaining distinct action is a second submitter: refuse.
  const whole = equivalent(buttons);
  return whole ? { buttons, shared: whole } : null;
}