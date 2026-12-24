
function run(argv) {
  const input = JSON.parse(argv[0]);
  const Mail = Application("Mail");
  const message = Mail.OutgoingMessage({ subject: input.subject, content: input.body, visible: false });
  Mail.outgoingMessages.push(message);
  for (const address of input.to) message.toRecipients.push(Mail.Recipient({ address: address }));
  for (const address of input.cc) message.ccRecipients.push(Mail.Recipient({ address: address }));
  message.send();
  return JSON.stringify({ sent: true });
}
