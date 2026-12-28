# Nereus Python SDK

Zero-dependency Python SDK for Nereus Agent Trajectory & OpenTelemetry GenAI observability.

```python
from openai import OpenAI
from nereus import observe, wrap_openai

client = wrap_openai(OpenAI())

@observe(kind="tool")
def lookup_order(order_id: str) -> str:
    return "Out for delivery"

@observe(session_id="order-1042")
def handle_order(question: str) -> str:
    res = client.chat.completions.create(
        model="gpt-4.1",
        messages=[{"role": "user", "content": question}],
    )
    return res.choices[0].message.content or ""
```
