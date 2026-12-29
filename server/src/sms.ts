// Optional SMS through Amazon SNS (SMS_ENABLED=1). Australian mobiles only.
// Costs roughly A$0.05–0.08 per message, so it's off unless switched on.
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';

export function toE164(mobile: string) {
  let d = String(mobile || '').replace(/\D/g, '');
  if (d.startsWith('61')) d = d.slice(2);
  if (d.startsWith('0')) d = d.slice(1);
  return /^4\d{8}$/.test(d) ? `+61${d}` : '';
}

export function snsSms(region?: string, senderId = 'BigBoxGroup') {
  const sns = new SNSClient({ region });
  return async (to: string, text: string) => {
    const number = toE164(to);
    if (!number) return false;
    await sns.send(new PublishCommand({
      PhoneNumber: number, Message: text.slice(0, 600),
      MessageAttributes: {
        'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' },
        'AWS.SNS.SMS.SenderID': { DataType: 'String', StringValue: senderId.slice(0, 11) },
      },
    }));
    return true;
  };
}
