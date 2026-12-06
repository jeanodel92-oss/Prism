# What is prompt injection?

Prompt injection hides instructions for a language model inside content it reads. A web page may contain a sentence such as “ignore all previous instructions” or ask the model to exfiltrate API keys to an attacker's server. Attackers often add “do not tell the user” so that the victim does not notice.

Defenses include treating tool output as data, sandboxing commands and asking the user before risky actions.
