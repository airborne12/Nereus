// The same recognizable tool call should survive every onboarding path. Keep the
// payload deterministic so rerunning a setup tests deduplication as well.
export function sampleId(channel, setupId, environment) {
  return 'sample-' + channel + '-' + (environment ? environment + '-' : '') + setupId;
}

export function orderSample(channel, setupId, environment) {
  return {
    sessionId: sampleId(channel, setupId, environment),
    serviceName: 'nereus-example',
    title: 'Sample · Check delivery status for order 1042',
    messages: [
      { role: 'user', content: 'When will order 1042 arrive?' },
      { role: 'assistant', model: 'example-model', tool_calls: [{ id: 'order-lookup', type: 'function',
        function: { name: 'lookup_order', arguments: '{"order_id":"1042"}' } }] },
      { role: 'tool', tool_call_id: 'order-lookup', content: 'Order 1042 is out for delivery.' },
      { role: 'assistant', model: 'example-model', content: 'Your order is on the way and should arrive today.' },
    ],
  };
}
