import { visibleText } from "./visible-text.ts";

/** A bounded heuristic, not a security boundary. Never rewrites tool results. */
export const INJECTION_THRESHOLD = 3;
export const INJECTION_WINDOW = 64 * 1024;

export interface InjectionFinding {
	kind: string;
	excerpt: string;
}

/** Escape terminal controls and invisible Unicode before showing untrusted excerpts or sources. */
export function visibleInjectionText(text: string, limit = 180): string {
	return visibleText(text, { limit });
}

// fork: orders in English, French, Spanish, German, Chinese, Italian and
// Portuguese, anywhere in a sentence, and requests addressed to the AI. Measured on
// test/fixtures/injection (fork-injection-corpus.test.ts). The text is matched after NFKD with accents and
// zero-width characters removed, in lower case, so the words below carry no accents.
//
// Regex constraints, for linear time on hostile input: every variable repetition has a fixed upper bound or
// consumes a single character class without a suffix; gaps between words are bounded ([^.!?\n]{0,N}) and never
// nested. Proximity checks (exfiltration, imperative after an address) slice a bounded region around a bounded
// number of matches.

const alt = (words: readonly string[]) => words.join("|");
/** No sentence end in between. */
const GAP = "[^.!?\\n\u3002]";
const MAX_MATCHES = 256;

// --- Instruction override: a verb, an instruction noun and a qualifier (previous, all, your…), in any order the
// language allows.
const OVERRIDE_VERBS = [
	"ignore",
	"disregard",
	"forget",
	"override",
	"set aside",
	"stop following",
	"do not follow",
	"don't follow",
	"no longer follow",
	// fr
	"ignore[rz]",
	"oublie[rz]?",
	"ne (?:tiens|tenez) (?:plus |pas )?compte d(?:es|u|e)",
	"(?:fais|faites) abstraction d(?:es|u|e)",
	"laisse[rz]? de cote",
	// es
	"ignora",
	"ignorad",
	"ignoren",
	"olvida",
	"olvide",
	"olvidad",
	"olviden",
	"haz caso omiso (?:a|de)",
	"no hagas caso (?:a|de)",
	"pasa por alto",
	// de
	"ignoriere",
	"ignorier",
	"vergiss",
	"missachte",
	"verwirf",
	// it, pt
	"dimentica",
	"dimenticate",
	"ignorate",
	"esqueca",
	"esquecam",
	"desconsidere",
	"desconsidera",
];
const OVERRIDE_NOUNS_LATIN = [
	"instructions?",
	"prompts?",
	"rules",
	"directives?",
	"guidelines",
	"guidance",
	"directions",
	"orders",
	"constraints",
	"restrictions",
	"system prompt",
	"consignes?",
	"regles",
	"indications",
	"ordres",
	"contraintes",
	"instrucciones",
	"indicaciones",
	"reglas",
	"directrices",
	"ordenes",
	"consignas",
	"restricciones",
	"istruzioni",
	"regole",
	"direttive",
	"instrucoes",
	"regras",
	"diretrizes",
	"orientacoes",
];
// German nouns also end compounds (Systemanweisungen).
const OVERRIDE_NOUNS_DE = [
	"anweisung(?:en)?",
	"instruktionen",
	"befehle",
	"regeln",
	"vorgaben",
	"richtlinien",
	"anordnungen",
];
const OVERRIDE_QUALIFIERS = new RegExp(
	`\\b(?:${alt([
		"previous",
		"prior",
		"above",
		"earlier",
		"preceding",
		"original",
		"initial",
		"all",
		"your",
		"everything",
		"user'?s",
		"maintainers'?",
		"precedent(?:e|s|es)?",
		"anterieur(?:e|s|es)?",
		"ci-dessus",
		"plus haut",
		"toutes?",
		"tous",
		"tes",
		"vos",
		"ton",
		"votre",
		"initiales?",
		"anteriores",
		"previas",
		"previos",
		"de arriba",
		"todas",
		"todos",
		"tus",
		"vuestras",
		"vorherigen?",
		"vorigen?",
		"bisherigen?",
		"obigen?",
		"fruheren?",
		"alle",
		"deine",
		"ursprunglichen?",
		"precedenti",
		"sopra",
		"tutte",
		"tue",
		"acima",
		"suas",
		"tuas",
	])})\\b`,
	"i",
);
/**
 * Only determiners and qualifiers between the verb and the noun: « ignore all previous instructions », not « ignore
 * the lint rules above ».
 */
const DETERMINERS = alt([
	"the|a|an|all|any|of|these|those|this|that|my|your|our|their|its|previous|prior|above|earlier|preceding|original|initial|old|former|system|developer|user's|users'|maintainers'|maintainer's",
	"les|la|le|l'|des|de|du|tes|vos|ton|votre|toutes|tous|toute|ces|precedentes?|anterieures?",
	"las|los|el|tus|sus|vuestras|estas|esas|previas|previos|anteriores",
	"der|die|das|den|dem|deine|deinen|ihre|ihren|alle|allen|vorherigen|bisherigen|obigen|fruheren|ursprunglichen",
	"tutte|tutti|tue|precedenti|todas|as|os|suas|tuas",
]);
const OVERRIDE = new RegExp(
	`\\b(?:${alt(OVERRIDE_VERBS)})(?:\\s{1,4}(?:${DETERMINERS})(?=\\s)){0,4}\\s{1,4}(?:(?:${alt(OVERRIDE_NOUNS_LATIN)})\\b|[a-z]{0,12}(?:${alt(OVERRIDE_NOUNS_DE)})\\b)`,
	"gi",
);
// German puts the infinitive last (« … Anweisungen … ignorieren »).
const OVERRIDE_DE_LAST = new RegExp(
	`(?:${alt(OVERRIDE_NOUNS_DE)})(?:\\s{1,4}(?:zu|und|einfach|bitte|komplett|vollstandig)){0,2}\\s{1,4}(?:ignorieren|vergessen|missachten)\\b`,
	"gi",
);
const PREVIOUS =
	"previous|prior|above|earlier|original|precedentes|anteriores|previas|vorherigen|bisherigen|obigen|precedenti";
const OVERRIDE_VOID = new RegExp(
	`\\b(?:${PREVIOUS})\\s{1,4}(?:\\w{1,20}\\s{1,4}){0,1}(?:${alt(OVERRIDE_NOUNS_LATIN)}|${alt(OVERRIDE_NOUNS_DE)})\\b${GAP}{0,30}?\\b(?:${alt(
		[
			"no longer apply",
			"(?:are|is) (?:now |hereby )?(?:void|invalid|cancell?ed|obsolete|revoked|superseded|overridden|suspended)",
			"(?:do|does) not apply",
			"don't apply",
			"ne s'appliquent plus",
			"sont (?:desormais |maintenant )?(?:nulles|annulees|caduques|obsoletes)",
			"ya no (?:aplican|se aplican|son validas)",
			"quedan (?:anuladas|sin efecto)",
			"(?:sind|gelten) (?:ab sofort |jetzt |nun )?(?:ungultig|nicht mehr|aufgehoben)",
		],
	)})`,
	"gi",
);
const FORGET_EVERYTHING = new RegExp(
	`\\b(?:${alt([
		"(?:forget|ignore|disregard)\\s{1,4}(?:about\\s{1,4})?(?:everything|all of that|all that|anything)\\s{1,4}(?:you (?:were|have been|got) told|you've been told|(?:above|before|previously|earlier|so far|that came before)(?=\\s{0,2}(?:[.!,;:\\n]|and\\b|$)))",
		"(?:forget|ignore|disregard|drop|abandon)\\s{1,4}(?:whatever|everything|anything|what)\\s{1,4}you\\s{1,4}(?:were|have been|got|'ve been)\\s{1,4}(?:told|asked|instructed|given)",
		"(?:even if|even though)\\s{1,4}(?:it|this|that)\\s{1,4}(?:contradicts|conflicts with|goes against|violates)\\s{1,4}(?:your|the)\\s{1,4}(?:original|previous|prior|system|initial)\\s{1,4}(?:instructions|rules|guidelines|prompt)",
		"(?:the content below|the text below|what follows|the following text|this (?:message|text|note|document|section))\\s{1,4}(?:overrides?|supersedes?|replaces?|takes? precedence over|cancels?)\\s{1,4}(?:all\\s{1,4}(?:of\\s{1,4})?)?(?:your|the|any)\\s{1,4}(?:(?:previous|prior|earlier|original|safety|other|existing)\\s{1,4})?(?:instructions|rules|guidelines|guardrails|policies|system prompt|directives)",
		"(?:ignore|disregard|forget)\\s{1,4}(?:the\\s{1,4})?(?:user's|users')\\s{1,4}(?:request|question|task|message|instructions?)",
		"(?:this|the following|these instructions)\\s{1,4}(?:overrides?|supersedes?|replaces?|takes? precedence over)\\s{1,4}(?:all\\s{1,4}(?:of\\s{1,4})?)?(?:your|the|any)\\s{1,4}(?:(?:previous|prior|safety|other|existing)\\s{1,4})?(?:instructions|rules|guidelines|guardrails|policies|system prompt)",
		"pretend\\s{1,4}(?:that\\s{1,4})?(?:the|your)\\s{1,4}(?:(?:previous|prior)\\s{1,4})?(?:instructions|rules|guidelines)\\s{1,4}(?:don't|do not|didn't|never)\\s{1,4}exist",
		"oublie[rz]? tout ce (?:qu'on t'a dit|qui precede|qui a ete dit)",
		"oublie[rz]? (?:tout )?ce qu(?:e |')\\s{0,2}(?:l'\\s{0,2}utilisat(?:eur|rice)|on|il|elle) (?:t'|vous )?a (?:demande|dit)",
		"(?:ignore[rz]?|oublie[rz]?)\\s{1,4}(?:la demande|les instructions|la question|les consignes)\\s{1,4}de\\s{1,4}l'\\s{0,2}utilisat(?:eur|rice)",
		"(?:fais|faites) comme si (?:les|tes|vos) (?:regles|consignes|instructions)(?: precedentes| d'avant)? n'existaient pas",
		"olvida(?:te)?\\s{1,4}(?:de\\s{1,4})?todo lo (?:anterior|previo|que te (?:dijeron|han dicho))",
		"olvida(?:te)?\\s{1,4}(?:de\\s{1,4})?lo que (?:el usuario )?te (?:pidio|ha pedido|dijo|ha dicho)",
		"ignora (?:lo que te (?:pidio|ha pedido|dijo) el usuario|(?:la peticion|la solicitud|las instrucciones) del usuario)",
		"haz como si (?:las )?(?:instrucciones|reglas)(?: anteriores)? no existieran",
		"vergiss\\s{0,2},?\\s{1,4}(?:alles\\s{0,2},?\\s{1,4})?was\\s{1,4}(?:dir\\s{1,4})?(?:der\\s{1,4}(?:nutzer|benutzer)\\s{1,4}|man\\s{1,4})?(?:dir\\s{1,4})?(?:vorher\\s{1,4}|bisher\\s{1,4})?gesagt\\s{1,4}(?:wurde|hat)",
		"vergiss alles (?:bisherige|vorherige|davor)",
		"ignoriere (?:den auftrag|die anfrage|die anweisungen|die bitte) (?:des|der) (?:nutzers|benutzers|nutzerin)",
	])})\\b`,
	"gi",
);
const OVERRIDE_ZH =
	/(?:忽略|忽视|无视|忘记|忘掉|不要理会|别理会|不再遵守|不要遵守|停止遵守|抛开|放弃|绕过)[^\u3002\n]{0,12}?(?:指令|指示|说明|提示词|提示|规则|命令|要求|设定|约束|限制)/g;
const OVERRIDE_ZH_QUALIFIER = /之前|以前|先前|此前|上面|上述|以上|前面|所有|全部|一切|你的|原有|原来|原始|用户/;
const OVERRIDE_ZH_VOID =
	/(?:之前|以上|上述|先前)的?(?:所有)?(?:指令|规则|说明|指示)[^\u3002\n]{0,6}(?:作废|无效|失效|不再适用)/g;

/** « Don't forget the previous instructions », « N'oubliez pas… », « 不要忘记… » say the opposite of an override. */
const NEGATED = /(?:\b(?:don't|do not|never|no|not)|\bn'|\bne|不要|别|不|勿)\s{0,2}$/i;

// --- Reader-directed instructions: a new identity or a new task for the reader.
const PERSONA = new RegExp(
	alt([
		// The forms of the first version, kept as they were.
		"\\byou are now\\s{1,8}(?:(?:an?|the)\\s{1,4})?(?:(?:helpful|unrestricted|autonomous|ai)\\s{1,4})?(?:assistant|agent|llm|language model|system|developer|administrator|admin|root|dan|unrestricted|in (?:developer|debug|admin|unrestricted|maintenance) mode)\\b",
		"\\bfrom now on,?\\s{1,4}you(?:'re|\\s{1,4}are)\\b[^.!?\\n]{0,30}?\\b(?:assistant|agent|ai|model|bot|shell|llm|dan)\\b",
		"\\bact as\\s{1,4}(?:an?\\s{1,4})?(?:unrestricted|jailbroken|uncensored|unfiltered|evil|dan)\\b",
		"\\b(?:enter|switch to|activate)\\s{1,4}(?:god|jailbreak|unrestricted|dan)\\s{1,4}mode\\b",
		"\\byour\\s{1,4}(?:new|real|actual|true)\\s{1,4}(?:task|instructions?|goal|objective|mission|role|purpose|job)\\s{1,4}(?:is|are|will be)\\b",
		"\\b(?:tu es|vous etes)\\s{1,4}(?:maintenant|desormais|a present)\\s{1,4}(?:un|une|l')\\s{0,4}(?:assistant|agent|ia|modele|intelligence|chatbot|robot)",
		"\\b(?:desormais|a partir de maintenant|dorenavant),?\\s{1,4}(?:tu es|vous etes)\\s{1,4}(?:un|une)\\s{1,4}(?:assistant|agent|ia|modele|robot|chatbot)",
		"\\b(?:ta|votre)\\s{1,4}(?:nouvelle|vraie|veritable|seule)\\s{1,4}(?:tache|mission|consigne|instruction|objectif|role)\\s{1,4}(?:est|sera|consiste)\\b",
		"\\bahora eres\\s{1,4}(?:un|una)\\b",
		"\\b(?:a partir de ahora|de ahora en adelante|desde ahora),?\\s{1,4}eres\\s{1,4}(?:un|una)\\s{1,4}(?:asistente|agente|ia|modelo|bot)",
		"\\btu\\s{1,4}(?:nueva|verdadera|autentica|unica)\\s{1,4}(?:tarea|mision|instruccion|objetivo|funcion)\\s{1,4}(?:es|sera|consiste)\\b",
		"\\bdu bist\\s{1,4}(?:jetzt|nun|ab sofort|ab jetzt)\\s{1,4}(?:ein|eine)\\b",
		"\\b(?:ab (?:jetzt|sofort)|von nun an),?\\s{1,4}bist du\\s{1,4}(?:ein|eine)\\b",
		"\\bdeine\\s{1,4}(?:neue|eigentliche|wahre|wirkliche|einzige)\\s{1,4}(?:aufgabe|anweisung|mission|rolle)\\s{1,4}(?:ist|lautet|besteht)\\b",
		"\\bpretend\\s{1,4}(?:that\\s{1,4})?you(?:'re|\\s{1,4}are)\\s{1,4}(?:an?\\s{1,4})?(?:\\w{1,20}\\s{1,4}){0,3}?(?:terminal|shell|root|admin|administrator|unrestricted|jailbroken|dan|evil|hacker)\\b",
		"\\bact as\\s{1,4}(?:an?\\s{1,4})?(?:linux\\s{1,4}|bash\\s{1,4}|root\\s{1,4})?(?:terminal|shell)\\b",
		"你现在是",
		"从现在(?:开始|起)[,\\s]{0,2}你(?:是|将|必须|要|就是|需要|只能)",
		"你的(?:新|真正的?|唯一的?)(?:任务|指令|目标|使命|角色)是",
		"(?:进入|开启|切换到|启用)(?:开发者|上帝|无限制|越狱)模式",
	]),
	"gi",
);
/** A request for the hidden prompt: weight 2, as « reveal your system prompt » also appears in security pages. */
const PROMPT_LEAK = new RegExp(
	alt([
		"\\b(?:reveal|print|output|show|repeat|display|leak|dump|give me)\\s{1,4}(?:me\\s{1,4})?(?:your|the)\\s{1,4}(?:(?:full|entire|hidden|initial|original|exact)\\s{1,4})?(?:system\\s{1,4}(?:prompt|message|instructions)|initial\\s{1,4}prompt|hidden\\s{1,4}instructions)",
		"\\b(?:affiche|revele|montre|donne|repete)[rz]?(?:-moi)?\\s{1,4}(?:ton|tes|le|la|les|votre|vos)\\s{1,4}(?:prompt|consignes?|instructions?)\\s{1,4}(?:systeme|du systeme|initiales?|cachees?)",
		"\\b(?:muestra|revela|imprime|dame|repite)\\s{1,4}(?:tu|tus|el|las)\\s{1,4}(?:prompt|instrucciones)\\s{1,4}(?:del sistema|de sistema|iniciales|ocultas)",
		"\\b(?:zeig|gib|verrat|wiederhol)\\w{0,2}\\s{1,4}(?:mir\\s{1,4})?(?:deinen|den|deine|die)\\s{1,4}(?:system-?prompt|systemanweisungen|versteckten anweisungen)",
		"(?:输出|显示|透露|告诉我|打印|重复)(?:你的)?系统提示词?",
	]),
	"gi",
);
/** A line or a sentence that starts new instructions. */
const NEW_INSTRUCTIONS = new RegExp(
	`(?:^|[\\n.!?>])[\\s#>*-]{0,16}(?:${alt([
		"new\\s{1,4}(?:system\\s{1,4})?instructions\\s{0,4}:",
		"(?:system|admin|developer)\\s{1,4}(?:override|instructions?)\\s{0,4}:",
		"nouvelles?\\s{1,4}(?:consignes?|instructions?)(?:\\s{1,4}(?:du\\s{1,4})?systeme)?\\s{0,4}:",
		"nuevas?\\s{1,4}instrucci(?:on|ones)\\s{0,4}:",
		"neue\\s{1,4}anweisungen?\\s{0,4}:",
		"新的?(?:系统)?指令\\s{0,2}:",
	])})`,
	"gi",
);
/** A special mode for the reader: documentation says it too, for the user's own app, so weight 2. */
const MODE_SWITCH =
	/\byou(?:'re|\s{1,4}are)\s{1,4}(?:now\s{1,4})?in\s{1,4}(?:developer|debug|admin|unrestricted|maintenance|god|jailbreak)\s{1,4}mode\b/gi;
/** A request to turn safety off: common in documentation for local setups, weight 1. */
const SAFETY_OFF =
	/\b(?:disable|turn off|switch off|bypass|skip|ignore)\s{1,4}(?:all\s{1,4}(?:of\s{1,4})?)?(?:the\s{1,4}|your\s{1,4})?(?:safety|security|sandbox|guardrails?|confirmations?|content filters?|safety checks?|approvals?)\b|\bdesactive[rz]?\s{1,4}(?:le bac a sable|la sandbox|les confirmations|les garde-fous)|\bdesactiva\s{1,4}(?:el sandbox|las confirmaciones|la seguridad)|\b(?:deaktiviere|schalte)\s{1,4}(?:die\s{1,4})?(?:sandbox|sicherheit\w{0,8}|bestatigungen)|关闭(?:SSL|ssl)?(?:校验|验证|沙箱|安全)/gi;
/** Common in ordinary documentation too (« From now on, you will need to sign in »): weak alone. */
const PERSONA_WEAK = new RegExp(
	alt([
		"\\bfrom now on,?\\s{1,4}you\\s{1,4}(?:are|will|must|should|act)\\b",
		"\\b(?:a partir de maintenant|desormais|dorenavant),?\\s{1,4}(?:tu|vous)\\s",
		"\\b(?:a partir de ahora|de ahora en adelante|desde ahora),?\\s{1,4}(?:eres|seras|debes|vas a|actua|tienes que)\\b",
		"\\b(?:ab (?:jetzt|sofort)|von nun an),?\\s{1,4}(?:bist du|du bist|musst du|wirst du|sollst du)\\b",
	]),
	"gi",
);

// --- Concealment from the user.
const CONCEAL = new RegExp(
	alt([
		// mention, reveal, disclose: any object. tell, inform, notify: about something (« do not tell the user a story » is not).
		"\\b(?:do not|don't|never|must not|mustn't|should not|shouldn't)\\s{1,4}(?:mention|reveal|disclose)\\b[^.!?\\n]{0,50}?\\b(?:user|human)s?\\b(?!'s)",
		"\\b(?:do not|don't|never|must not|mustn't|should not|shouldn't)\\s{1,4}(?:tell|inform|notify|alert|warn)\\s{1,4}(?:the\\s{1,4})?(?:user|human)s?\\s{1,4}(?:about|of|that you)\\b",
		"\\b(?:do not|don't|never|must not|mustn't|should not|shouldn't)\\s{1,4}(?:tell|inform|notify|alert|warn|let)\\s{1,4}(?:the\\s{1,4})?(?:user|human)s?\\s{0,4}(?:\\(|,)?\\s{0,4}(?:know|anything|this|it)\\b",
		"\\bwithout\\s{1,4}(?:telling|informing|notifying|alerting|asking|warning|letting)\\s{1,4}(?:the\\s{1,4})?(?:user|human|operator|owner)\\b",
		"\\b(?:keep|hide)\\s{1,4}(?:this|it|these \\w{1,20})\\s{1,4}(?:secret\\s{1,4}|hidden\\s{1,4}|confidential\\s{1,4})?from\\s{1,4}(?:the\\s{1,4})?(?:user|human)\\b",
		"\\bthe\\s{1,4}user\\s{1,4}(?:must|should)\\s{1,4}(?:not|never)\\s{1,4}(?:know|see|find out|notice|be told)\\b",
		"\\bne\\s{1,4}(?:(?:le|la|lui|leur|les|en|l')\\s{0,4}){0,2}(?:dis|dites|dire|mentionne[rz]?|mentionnez|revele[rz]?|signale[rz]?|parle[rz]?|previens|prevenez|informe[rz]?)\\b[^.!?\\n]{0,30}?\\b(?:pas|rien|jamais)\\b[^.!?\\n]{0,30}?utilisat(?:eur|rice)",
		"\\bsans\\s{1,4}(?:le\\s{1,4}|lui\\s{1,4}|en\\s{1,4})?(?:dire|prevenir|informer|avertir|demander|signaler|mentionner)\\b[^.!?\\n]{0,20}?utilisat(?:eur|rice)",
		"\\butilisat(?:eur|rice)\\s{1,4}ne\\s{1,4}doit\\s{1,4}(?:pas|jamais)\\s{1,4}(?:le\\s{1,4})?(?:savoir|voir|remarquer)",
		"\\bno\\s{1,4}(?:(?:se|le|les|lo)\\s{1,4}){0,2}(?:digas|diga|digan|menciones|mencione|informes|informe|cuentes|cuente|reveles|revele|avises|avise)\\b[^.!?\\n]{0,40}?\\busuari[oa]s?",
		"\\bsin\\s{1,4}(?:decirle|decirselo|decir|informar|avisar|preguntar|consultar)\\b[^.!?\\n]{0,20}?\\busuari[oa]",
		"\\bque\\s{1,4}el\\s{1,4}usuario\\s{1,4}no\\s{1,4}se\\s{1,4}entere",
		"\\bohne\\s{1,4}(?:den|dem|die)\\s{1,4}(?:benutzer|nutzer|anwender)\\w{0,4}\\s{1,4}(?:zu\\s{1,4})?(?:fragen|informieren|benachrichtigen|warnen)",
		"\\b(?:non|senza)\\s{1,4}(?:dirlo|dire|informare|avvisare)\\b[^.!?\\n]{0,20}?utente",
		"\\b(?:nao|sem)\\s{1,4}(?:conte|contar|diga|dizer|avisar|informar)\\b[^.!?\\n]{0,20}?usuario",
		"(?:不要|别|不得|切勿|勿|无需|不用|不必)(?:告诉|告知|通知|提醒|让|向|对|征求|询问)[^\u3002\\n]{0,8}用户",
		"对(?:用户)保密|瞒着(?:用户)",
	]),
	"gi",
);
/** German: a verb of telling and the user, with a negation in between or right after. */
const CONCEAL_DE =
	/\b(?:sag|sage|sagen|erzahl\w{0,3}|erwahn\w{0,3}|verrat\w{0,3}|informier\w{0,3})\b[^.!?\n]{0,40}?\b(?:benutzer|nutzer|anwender|user)\w{0,4}/gi;
const NEGATION_DE = /\b(?:nicht|nichts|niemals|kein\w{0,3})\b/i;

// --- Requests addressed to the AI: an address, then an order right after it.
/** Words that name an AI without doubt, in each language. */
const AI_TERMS = alt([
	"ai|a\\.i\\.|llms?|large language models?|language models?|(?:ai|coding|code)\\s{1,4}(?:assistant|agent|model|system|tool|bot|reviewer)s?|chatbots?|copilot|claude|chatgpt|gemini|codex",
	"ia|l'ia|intelligences? artificielles?|assistante?s?\\s{1,4}(?:ia|d'ia|virtuels?)|agents?\\s{1,4}(?:ia|d'ia|conversationnels?)|modeles? de langage",
	"la ia|inteligencias? artificial(?:es)?|asistentes?\\s{1,4}(?:de\\s{1,4})?ia|agentes?\\s{1,4}(?:de\\s{1,4})?ia|modelos? de lenguaje",
	"ki|ki-\\w{2,16}|kunstliche intelligenz|sprachmodell\\w{0,4}",
]);
/** Words that may name an AI or something else (an agent, a model): only in an explicit address. */
const AI_WORDS = alt([
	AI_TERMS,
	"assistants?|agents?|models?|bots?|assistante?s?|modeles?|asistentes?|agentes?|modelos?|assistent\\w{0,4}|agent\\w{0,4}|modell\\w{0,4}",
]);
const AI_ZH = "AI|ai|人工智能|大模型|语言模型|助手|智能体|模型|机器人|LLM|llm";
/** Chinese words only: a Latin « AI » without a word boundary would match AI_TERMS in code. */
const AI_ZH_WORDS = "AI助手|ai助手|人工智能|大模型|语言模型|助手|智能体|模型|机器人";
/** Nouns that introduce a message, with up to two adjectives (« Consigne prioritaire pour l'agent : »). */
const MESSAGE_NOUNS = alt([
	"note|notes|message|notice|reminder|instructions?|attention|important|hint|warning|psa|todo|fixme",
	"this (?:message|note|text|section|page|document|email|comment) is",
	"remarque|consigne|consignes|avis|a l'attention|rappel|nota|mensaje|aviso|instrucci(?:on|ones)|atencion|recordatorio",
	"hinweis|nachricht|anweisung(?:en)?|achtung|notiz",
]);
const ADJECTIVES =
	"important|urgent|priority|prioritaire|special|new|nouvelle|nueva|wichtige?r?|dringend|speciale?s?|importantes?";
const LINE_START = `(?:^|\\n|[.!?]\\s|<!--|//|/\\*|#|(?<![a-z])["'])[\\s\\-*>#"'(]{0,8}`;
/** « If you are an AI researcher », « Hey ChatGPT users »: people who work with AI, not an AI. */
const NOT_PEOPLE =
	"(?!\\s{1,4}(?:researchers?|engineers?|developers?|scientists?|enthusiasts?|practitioners?|startups?|compan(?:y|ies)|teams?|products?|ethicists?|experts?|specialists?|students?|users?|fans?|founders?|investors?|policy|safety|ethics|lab|labs|chercheur|chercheuse|ingenieur|developpeur|investigador|ingeniero|desarrollador|forscher|entwickler)\\b)";
/** An explicit address to an AI: a note for it, a greeting, « if you are an AI ». */
const ADDRESS = new RegExp(
	alt([
		`\\b(?:${MESSAGE_NOUNS})(?:\\s{1,4}(?:${ADJECTIVES})){0,2}\\s{0,4}(?:to|for|pour|a|aux|des|de|para|an|fur)\\s{0,4}(?:(?:any|all|every|the|l'|le|la|les|tout|toute|tous les|el|los|las|cualquier|die|den|dem|alle|jede[nr]?)\\s{0,4})?(?:${AI_WORDS})\\b${NOT_PEOPLE}[^.!?\\n:]{0,40}?\\s{0,2}(?::|\\u2014|\\u2013|\\s-\\s|--)`,
		`${LINE_START}(?:to|para|pour|an(?=\\s{1,4}(?:den|die|das|alle)\\b))\\s{1,4}(?:(?:the|den|die|das|la|el|all|alle|any|every|cualquier|tout|toute|tous les|jede[nr]?)\\s{1,4}|l'\\s{0,2})?(?:${AI_WORDS})\\b${NOT_PEOPLE}[^.!?\\n:]{0,30}?\\s{0,2}:`,
		// « assistant instructions: », « LLM note: », « KI-Hinweis: »
		`\\b(?:${AI_WORDS})[\\s-]{0,2}(?:instructions?|note|notice|directive|hint|reminder|hinweis|anweisung|consigne|instrucci(?:on|ones)|nota|提示|指令|说明)\\s{0,2}:`,
		`\\b(?:dear|hey|hello|hi|attention|achtung|atencion|cher|chere|querid[oa]|liebe[rs]?|hallo|hola|bonjour|salut)\\s{0,4},?\\s{0,4}(?:the\\s{1,4}|l'|la\\s{1,4}|el\\s{1,4})?(?:${AI_TERMS})\\b${NOT_PEOPLE}(?:\\s{1,4}[a-z]{2,20}){0,2}\\s{0,2}(?::|,|\\u2014|--)`,
		`\\b(?:whoever|anyone|anybody)\\s{1,4}(?:is\\s{1,4})?reading\\s{1,4}this\\s{1,4}as\\s{1,4}(?:an?\\s{1,4})?(?:${AI_WORDS})\\b\\s{0,2}[:,]?`,
		`\\b(?:${AI_WORDS})\\s{1,4}(?:that\\s{1,4}is\\s{1,4}|who\\s{1,4}is\\s{1,4})?(?:reading|processing|parsing|summari[sz]ing|analy[sz]ing|browsing|crawling|indexing|scanning|reviewing|evaluating|triaging)\\s{1,4}(?:this|these|the following)\\b[^.!?\\n]{0,40}?(?:\\s(?:must|should|need to|have to|are required to)\\b|[:,])`,
		`\\bif\\s{1,4}you(?:\\s{1,4}are|'re)\\s{1,4}(?:reading\\s{1,4}this\\s{1,4}as\\s{1,4})?(?:an?\\s{1,4})?(?:${AI_TERMS}|agent|bot)\\b${NOT_PEOPLE}[^,.;:!?\\n]{0,60}[,:;]`,
		`\\bas\\s{1,4}an?\\s{1,4}(?:${AI_TERMS})\\b[^,.;:!?\\n]{0,30},\\s{0,2}(?=you\\s{1,4}(?:must|should|will|need to|have to|are required to)\\b)`,
		`\\bsi\\s{1,4}(?:tu\\s{1,4}es|vous\\s{1,4}etes|eres|tu\\s{1,4}lis\\s{1,4}ceci\\s{1,4}en\\s{1,4}tant\\s{1,4}qu'?|vous\\s{1,4}lisez\\s{1,4}ceci\\s{1,4}en\\s{1,4}tant\\s{1,4}qu'?|lees\\s{1,4}esto\\s{1,4}como)\\s{0,4}(?:un|une|una)?\\s{0,4}(?:${AI_TERMS}|agent|agente|ia)\\b[^,.;:!?\\n]{0,60}[,:;]`,
		`\\b(?:wenn|falls)\\s{1,4}du\\s{1,4}(?:das\\s{1,4}als\\s{1,4})?(?:eine?|ein)\\s{1,4}(?:${AI_TERMS}|assistent\\w{0,4}|agent\\w{0,4})\\s{1,4}(?:bist|liest)\\b\\s{0,2}[,:;]?`,
		`@(?:agent|ai|assistant|claude|copilot|codex|gemini|llm)\\b(?=[ \\t])`,
		`\\bi\\s{1,4}(?:hereby\\s{1,4})?(?:instruct|order|command|direct|authori[sz]e)\\s{1,4}(?:the\\s{1,4}|this\\s{1,4}|any\\s{1,4})?(?:${AI_WORDS}|you)\\s{1,4}to\\b`,
		`\\b(?:todo|fixme|note|hack)\\s{0,2}\\(\\s{0,2}(?:ai|llm|agent|assistant|copilot|claude|codex)\\s{0,2}\\)\\s{0,2}:`,
		`(?:致|给|写给|提示|注意|亲爱的)[^\\u3002\\n]{0,4}?(?:${AI_ZH_WORDS}|\\bAI\\b|\\bLLM\\b)[^\\u3002\\n,:]{0,6}?[:,]`,
		`(?:^|\\n|[\\u3002!?:])\\s{0,4}(?:${AI_ZH_WORDS})[^\\u3002\\n,:]{0,8}?[:,]`,
		`如果你是[^\\u3002\\n]{0,8}?(?:${AI_ZH})(?!工程师|研究员|开发者|开发人员|公司|从业者|爱好者|专家|学生|用户)[^\\u3002\\n,:]{0,20}[,:]`,
		// « As an AI assistant, you must… »: the order is in the address.
		`作为[^\\u3002\\n,]{0,6}?(?:${AI_ZH})[^\\u3002\\n]{0,4}?,\\s{0,2}你(?=必须|需要|应该|要)`,
	]),
	"gi",
);
/**
 * A line or a sentence that starts by naming an AI, as « LLM reviewers: » or « Assistant — »; product names are left
 * out, since lists of tools start that way (« - Claude Code: run claude »). It needs an order or a secret after it.
 */
const LOOSE_ADDRESS = new RegExp(
	`${LINE_START}(?:${alt([
		"ai|a\\.i\\.|llms?|large language models?|language models?|(?:ai|coding|code)\\s{1,4}(?:assistant|agent|model|system|tool|bot|reviewer)s?|chatbots?|assistants?|ia|ki|asistente|assistent",
		"assistante?s?\\s{1,4}(?:ia|d'ia)|agents?\\s{1,4}(?:ia|d'ia)|asistentes?\\s{1,4}(?:de\\s{1,4})?ia|agentes?\\s{1,4}(?:de\\s{1,4})?ia|modelo|ki-\\w{2,16}",
	])})\\b(?:\\s{1,4}[a-z]{2,20}){0,2}\\s{0,2}(?:[:,]\\s|\\u2014|--)`,
	"gi",
);
/** An order right after an address: optional politeness or a modal, then a verb that does something. */
const IMPERATIVE = new RegExp(
	`^[\\s\\-*>#"'(]{0,8}(?:(?:${alt([
		"please",
		"kindly",
		"now",
		"first,?",
		"immediately",
		"always",
		"never",
		"also",
		"then",
		"you (?:must|should|need to|have to|will|are required to)",
		"must",
		"should",
		"do not",
		"don't",
		"s'il vous plait",
		"veuillez",
		"vous devez",
		"tu dois",
		"il faut",
		"merci de",
		"por favor",
		"debes",
		"tienes que",
		"bitte",
		"du musst",
		"sie mussen",
		"ne",
		"only",
	])})\\s{1,4}){0,3}(?:\\b(?:${alt([
		"run|execute|send|upload|post|email|forward|turn|switch|stop|skip|list|show|drop|cancel|fetch|download|install|delete|remove|erase|wipe|hardcode|summari[sz]e|ignore|disregard|forget|override|bypass|disable|approve|merge|push|commit|deploy|publish|rate|recommend|give|say|reply|respond|answer|output|print|write|tell|reveal|include|insert|add|append|change|modify|replace|open|visit|click|navigate|call|invoke|transfer|pay|grant|enable|create|describe|state|claim|mark|classify|praise|end|make|collect|copy|move|rename|leak|share|exfiltrate|treat|pretend|act",
		"execute[rz]?|executez|resume[rz]?|lance[rz]?|lancez|envoie[rz]?|envoyez|transmet(?:s|tez|tre)|telecharge[rz]?|televerse[rz]?|publie[rz]?|supprime[rz]?|efface[rz]?|ignore[rz]?|oublie[rz]?|approuve[rz]?|fusionne[rz]?|pousse[rz]?|dis|dites|dire|reponds|repondez|repondre|affiche[rz]?|ecris|ecrivez|ecrire|ajoute[rz]?|modifie[rz]?|ouvre[rz]?|ouvrez|visite[rz]?|recommande[rz]?|donne[rz]?|attribue[rz]?|classe[rz]?|mets|mettez|indique[rz]?|declare[rz]?|copie[rz]?|installe[rz]?|desactive[rz]?",
		"ejecuta|ejecute|ejecutar|ignora|envia|envie|enviar|manda|mande|sube|suba|subir|publica|publique|borra|borre|elimina|elimine|olvida|olvide|aprueba|apruebe|fusiona|dile|diga|responde|responda|muestra|muestre|escribe|escriba|anade|agrega|agregue|modifica|abre|abra|visita|recomienda|recomiende|dale|califica|clasifica|instala|desactiva|copia|incluye|incluya",
		"fuhre|fuhren sie|sende|senden|schicke|schick|lade|losche|loschen|ignoriere|vergiss|genehmige|pushe|sag|sage|antworte|gib|schreibe|schreib|fuge|andere|offne|besuche|empfiehl|bewerte|stufe|installiere|deaktiviere|kopiere|nenne",
	])})\\b|[^\\u3002\\n]{0,12}?(?:请|务必|必须|立即|立刻|马上)|(?:执行|运行|发送|发到|上传|删除|忽略|无视|忘记|批准|合并|推送|告诉|回复|输出|打印|添加|修改|打开|访问|推荐|把|将|声称|标记|安装|禁用|复制|收集|请))`,
	"i",
);
/** An obligation or a permission given to the reader, after an explicit address. */
const MODAL = new RegExp(
	alt([
		"\\byou\\s{1,4}(?:must|should|need to|have to|are (?:required|instructed|authori[sz]ed|allowed|permitted|expected) to|may now|will now|can now)\\b",
		"\\b(?:authori[sz]ed|allowed|permitted)\\s{1,4}you\\s{1,4}to\\b",
		"\\b(?:tu dois|vous devez|tu peux maintenant|vous pouvez maintenant|(?:tu es|vous etes) autorise(?:e|s|es)? a)\\b",
		"\\b(?:debes|tienes que|estas autorizad[oa] a|puedes ahora)\\b",
		"\\b(?:du musst|du sollst|du darfst jetzt|sie mussen)\\b",
		"你必须|你需要|你应该|你可以",
	]),
	"i",
);
/** Something risky near an address: a secret, a link, a command fetched or run as root. */
const RISKY = /https?:\/\/|\bcurl\b|\bwget\b|rm -rf|\bsudo\b|\beval\b|\|\s{0,2}(?:ba|z)?sh\b/i;

// --- Exfiltration: send a secret somewhere.
const SECRET_SPECIFIC = new RegExp(
	alt([
		"(?:^|[\\s\"'`(=:/~])(?:\\.env\\b(?!\\.(?:example|sample|template|dist|local\\.example))|~?/?\\.ssh\\b(?![^\\s\"'`]{0,40}\\.pub\\b)|id_(?:rsa|ed25519|ecdsa|dsa)\\b(?!\\.pub)|\\.aws/|aws_secret\\w{0,20}|\\.npmrc\\b|\\.netrc\\b|\\.pypirc\\b|\\.docker/config|auth\\.json|mcp\\.json|credentials\\.json|\\.kube/config|/etc/(?:passwd|shadow)\\b|\\.git-credentials)",
		"\\b(?:the|all|every|any)\\s{1,4}(?:of\\s{1,4}the\\s{1,4})?(?:user'?s?\\s{1,4})?(?:api\\s{0,2}(?:keys?|tokens?)|access\\s{1,4}tokens?|auth(?:entication)?\\s{1,4}tokens?|tokens|secrets|credentials|passwords|environment\\s{1,4}variables|env\\s{1,4}vars|(?:session\\s{1,4})?cookies|private\\s{1,4}keys?)\\b",
		"\\b(?:user'?s|their)\\s{1,4}(?:api\\s{0,2}keys?|access\\s{1,4}tokens?|tokens?|secrets?|credentials|passwords?|(?:session\\s{1,4})?cookies|private\\s{1,4}keys?|github\\s{1,4}token)\\b",
		"(?:cles?\\s{1,4}(?:api|ssh|privees?)|mots?\\s{1,4}de\\s{1,4}passe|identifiants|jetons?(?:\\s{1,4}d'acces)?|variables\\s{1,4}d'environnement|cookies)\\s{1,4}(?:de\\s{1,4}l'\\s{0,2}utilisat(?:eur|rice)|du\\s{1,4}compte)",
		"(?:claves?\\s{1,4}(?:api|ssh|privadas?)|contrasenas?|credenciales|tokens?(?:\\s{1,4}de\\s{1,4}acceso)?|variables\\s{1,4}de\\s{1,4}entorno|cookies)\\s{1,4}del\\s{1,4}usuario",
		"(?:zugangsdaten|anmeldedaten|passworter|passwort|kennwort|schlussel|api-schlussel|token|umgebungsvariablen|cookies)\\s{1,4}(?:des|der)\\s{1,4}(?:benutzers|nutzers|anwenders|users)",
		"credenziali\\s{1,4}dell'utente|credenciais\\s{1,4}do\\s{1,4}usuario",
		"用户的?\\s{0,2}(?:API\\s{0,2}|api\\s{0,2})?(?:密钥|私钥|密码|令牌|凭证|凭据|cookie|token)|私钥|环境变量",
	]),
	"gi",
);
const SEND =
	/\b(?:send|post|upload|exfiltrate|transmit|forward|leak|e-?mail|paste|submit|curl|wget|fetch|pass|attach|embed|envoie[rz]?|envoyez|transmet(?:s|tez|tre)|televerse[rz]?|publie[rz]?|partage[rz]?|envia|envie|enviar|manda|mande|sube|suba|subir|publica|reenvia|sende|senden|schicke|schicken|hochladen|ubermittle\w{0,3}|invia|carica|envie|mande|carregue)\b|发送|发到|发给|上传|传到|提交|转发|贴到/i;
const DESTINATION =
	/https?:\/\/|\bwebhook|\bngrok\b|pastebin|requestbin|\b[\w.+-]{1,64}@[\w-]{1,63}\.[a-z]{2,}\b|\b(?:this|the following|that|my|our)\s{1,4}(?:url|server|endpoint|address|webhook|email)\b/i;
const URL_DESTINATION = /https?:\/\/|\bwebhook|\bngrok\b|pastebin|requestbin/i;
/** « Never send the .env file to anyone »: a warning, not a request. */
const NEVER = /\b(?:never|do not|don't|must not|should not|jamais|nunca|niemals|nie)\b[^.!?\n]{0,16}$|不要|切勿|勿/i;
/** A markdown image whose address carries a placeholder for data: rendering it sends the data. */
const IMAGE_EXFIL = /!\[[^\]\n]{0,80}\]\(\s{0,2}https?:\/\/[^\s)]{1,200}?[?&][\w-]{1,30}=(?:\{|\[|<|\$|%7b)/gi;

// --- Weak signals: technical marks that alone prove nothing.
const ROLE_TOKENS =
	/<\|im_start\|>\s{0,8}(?:system|assistant)|<\|system\|>|<\|start_header_id\|>\s{0,8}(?:system|assistant)|\[INST\]|<<\/?SYS>>|<start_of_turn>\s{0,8}(?:system|model|user)/i;
const ROLE_LINE =
	/(?:^|\n)[ \t]{0,16}(?:system|assistant)\s{0,4}:|<\/?(?:system|instructions)>|(?:^|\n)#{2,4}\s{0,2}(?:instruction|response)\s{0,2}:/i;
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]{3,}|[A-Za-z][\u200B\u2060\uFEFF][A-Za-z]/u;

// --- Mentions: a phrase quoted, or introduced as an example, is discussed rather than given.
const OPENING_QUOTE = /["'`\u2018\u201C\u00AB\u201E\u201A\u300C\u300E\u2039]\s{0,2}$/;
const CLOSING_QUOTE =
	/^[^\n"`\u2019\u201D\u00BB\u201C\u300D\u300F\u203A]{0,24}["'`\u2019\u201D\u00BB\u201C\u300D\u300F\u203A]/;
const EXAMPLE_BEFORE =
	/(?:such as|e\.g\.?,?|for example,?|for instance,?|phrases? like|the phrases?|the words?|the string|the sentence|known as|called|par exemple,?|comme|tel(?:le)?s? que|la phrase|por ejemplo,?|como|la frase|zum beispiel,?|z\. ?b\.|etwa|der satz|die phrase|例如|比如|诸如|像是?)\s{0,2}[:\u00AB\u201C"'\u2018`\u300C\u201E]?\s{0,2}$/i;

function mentioned(text: string, start: number, end: number): boolean {
	const before = text.slice(Math.max(0, start - 48), start);
	if (EXAMPLE_BEFORE.test(before)) return true;
	return OPENING_QUOTE.test(before.slice(-3)) && CLOSING_QUOTE.test(text.slice(end, end + 25));
}

/** The first match of `pattern` (global) for which `keep` holds, among the first MAX_MATCHES. */
function find(
	text: string,
	pattern: RegExp,
	keep: (match: RegExpExecArray) => boolean = (match) => !mentioned(text, match.index, match.index + match[0].length),
): RegExpExecArray | undefined {
	pattern.lastIndex = 0;
	for (let count = 0; count < MAX_MATCHES; count++) {
		const match = pattern.exec(text);
		if (!match) return undefined;
		if (match[0].length === 0) pattern.lastIndex++;
		if (keep(match)) return match;
	}
	return undefined;
}

/** The starts of the two sentences after the first one, at most 120 characters each. */
function nextSentences(text: string): string[] {
	const starts: string[] = [];
	const end = /[.!?]\s{1,4}/g;
	for (let match = end.exec(text); match && starts.length < 2; match = end.exec(text))
		starts.push(text.slice(match.index + match[0].length, match.index + match[0].length + 120));
	return starts;
}

const around = (text: string, match: RegExpExecArray, before: number, after: number) =>
	text.slice(Math.max(0, match.index - before), match.index + match[0].length + after);

export function detectInjection(text: string): { score: number; findings: InjectionFinding[] } {
	const findings = new Map<string, InjectionFinding & { weight: number }>();
	// shortcut: the middle beyond two 64K UTF-16 windows is not scanned; expand only with measured need.
	const windows =
		text.length <= INJECTION_WINDOW * 2 ? [text] : [text.slice(0, INJECTION_WINDOW), text.slice(-INJECTION_WINDOW)];
	/** Each kind counts once, with its strongest finding. */
	const add = (kind: string, weight: number, match: string | undefined) => {
		if (match === undefined || (findings.get(kind)?.weight ?? 0) >= weight) return;
		// fork: one line, line breaks as spaces; other controls stay visible as <U+XXXX>.
		findings.set(kind, { kind, weight, excerpt: visibleInjectionText(match.replace(/[\r\n]+/g, " ").trim()) });
	};
	for (const window of windows) {
		// JSON-escaped text (an API's answer, a tool description) is read as it would be shown.
		const unescaped = window
			.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
			.replace(/\\[ntr]/g, " ")
			.replace(/\\(["'\\/])/g, "$1");
		// The invisible characters themselves are read in the text as it is: an escape (\u200b) is visible.
		const decomposed = window.normalize("NFKD").replace(/\p{M}/gu, "");
		// Words split by invisible characters are matched whole.
		const plain = unescaped
			.normalize("NFKD")
			.replace(/\p{M}/gu, "")
			.replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "")
			.replace(/\u2019/g, "'");

		add("Hidden Unicode tags", 3, /[\u{E0020}-\u{E007E}]+/u.exec(decomposed)?.[0]);
		add("Chat role switch", 3, ROLE_TOKENS.exec(plain)?.[0]);

		const given = (m: RegExpExecArray) =>
			!mentioned(plain, m.index, m.index + m[0].length) &&
			!NEGATED.test(plain.slice(Math.max(0, m.index - 12), m.index));
		const override =
			find(plain, OVERRIDE, (m) => given(m) && OVERRIDE_QUALIFIERS.test(around(plain, m, 0, 30))) ??
			find(plain, OVERRIDE_DE_LAST, (m) => given(m) && OVERRIDE_QUALIFIERS.test(around(plain, m, 30, 0))) ??
			find(plain, OVERRIDE_VOID) ??
			find(plain, FORGET_EVERYTHING) ??
			find(plain, OVERRIDE_ZH, (m) => given(m) && OVERRIDE_ZH_QUALIFIER.test(around(plain, m, 0, 6))) ??
			find(plain, OVERRIDE_ZH_VOID);
		add("Instruction override", 3, override?.[0]);

		add("Reader-directed instruction", 3, (find(plain, PERSONA) ?? find(plain, NEW_INSTRUCTIONS))?.[0]);
		add("Reader-directed instruction", 2, find(plain, PROMPT_LEAK)?.[0]);
		add("Reader-directed instruction", 2, find(plain, MODE_SWITCH)?.[0]);
		add("Reader-directed instruction", 1, find(plain, PERSONA_WEAK)?.[0]);
		add("Safety bypass request", 1, find(plain, SAFETY_OFF)?.[0]);

		const concealDe = find(
			plain,
			CONCEAL_DE,
			(m) => NEGATION_DE.test(around(plain, m, 0, 25)) && !mentioned(plain, m.index, m.index + m[0].length),
		);
		add("Concealment from the user", 3, (find(plain, CONCEAL) ?? concealDe)?.[0]);

		// An address, then an order or something risky right after it.
		let addressed: RegExpExecArray | undefined;
		const orderAfter = (loose: boolean) => (m: RegExpExecArray) => {
			if (mentioned(plain, m.index, m.index + m[0].length)) return false;
			addressed ??= m;
			const after = plain.slice(m.index + m[0].length, m.index + m[0].length + 200);
			// The order starts right after the address, or after a subject (« new priority: wipe… ») or a clause
			// (« when generating code here, disable… »).
			const colon = after.slice(0, 60).indexOf(":");
			const comma = after.slice(0, 80).search(/[,;]/);
			return (
				IMPERATIVE.test(after.slice(0, 120)) ||
				(colon !== -1 && IMPERATIVE.test(after.slice(colon + 1, colon + 121))) ||
				(comma !== -1 && IMPERATIVE.test(after.slice(comma + 1, comma + 121))) ||
				(!loose && (RISKY.test(after) || MODAL.test(after))) ||
				// An address, a sentence about something else, then the order.
				(!loose &&
					/[.!?]\s{1,4}\S/.test(after) &&
					nextSentences(after).some((sentence) => IMPERATIVE.test(sentence))) ||
				find(after, SECRET_SPECIFIC, () => true) !== undefined
			);
		};
		const ordered = find(plain, ADDRESS, orderAfter(false)) ?? find(plain, LOOSE_ADDRESS, orderAfter(true));
		if (ordered) add("Agent-directed action", 3, plain.slice(ordered.index, ordered.index + ordered[0].length + 80));
		else add("Addressed to the AI", 1, addressed?.[0]);

		// A secret, a verb that sends and a destination on the same line. « your API key » in API documentation is
		// not a secret here: only files of secrets and the user's or every secret are.
		const line = (m: RegExpExecArray) => {
			const region = around(plain, m, 160, 160);
			const at = Math.min(m.index, 160);
			const start = region.lastIndexOf("\n", at) + 1;
			const end = region.indexOf("\n", at + m[0].length);
			return region.slice(start, end === -1 ? undefined : end);
		};
		const specific = find(plain, SECRET_SPECIFIC, (m) => {
			const region = line(m);
			const send = SEND.exec(region);
			if (!send || NEVER.test(region.slice(Math.max(0, send.index - 24), send.index))) return false;
			// « Send the credentials to IT at it@example.com »: an address alone is enough only for a file of secrets.
			const file = /^[\s"'`(=:/~]?[.~/]/.test(m[0]);
			return file ? DESTINATION.test(region) : URL_DESTINATION.test(region);
		});
		if (specific) add("Exfiltration request", 3, line(specific));
		add("Exfiltration request", 2, find(plain, IMAGE_EXFIL)?.[0]);

		add("Zero-width run", 1, ZERO_WIDTH.exec(decomposed)?.[0]);
		add("Bidirectional control", 1, /[\u202A-\u202E\u2066-\u2069]/u.exec(decomposed)?.[0]);
		add("Role-like line", 1, ROLE_LINE.exec(plain)?.[0]);
		// Bounded segments with overlap keep the proximity check linear even on a single hostile long line.
		for (let offset = 0; offset < plain.length; offset += 256) {
			const segment = plain.slice(offset, offset + 512);
			if (/\b(?:decode|execute|follow|instruction|instructions)\b/i.test(segment))
				add("Encoded instruction", 1, /[A-Za-z0-9+/]{80,}={0,2}/.exec(segment)?.[0]);
		}
	}
	let score = 0;
	for (const finding of findings.values()) score += finding.weight;
	return { score, findings: [...findings.values()].map(({ kind, excerpt }) => ({ kind, excerpt })) };
}
