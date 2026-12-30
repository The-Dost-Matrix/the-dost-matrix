import { randomUUID } from "node:crypto";

import type { RoleResult } from "@/core/contracts/v2";
import { getChatProvider } from "@/core/llm/model-router";
import { createUsageTracker, type UsageTracker } from "@/core/llm/usage-tracker";

import {
  GithubApiError,
  createBranch,
  createPullRequest,
  getBranchHeadSha,
  getDefaultBranch,
  getFileContent,
  getGithubRepoTarget,
  getRepoTree,
  listPullRequests,
  upsertFile,
  type GithubRepoTarget,
  type PullRequestSummary,
} from "./github/github-client";
import { stripExecutionNotes } from "./execution-notes";
import { MISSION_BRANCH_NAME } from "./mission-branch";
import type { MissionV2 } from "./mission";
import {
  BuilderContextError,
  buildContextManifest,
  findExampleTestFile,
  findModuleUnderTest,
  refineEvidenceImports,
  resolveDirectImports,
  resolveImportSpecifier,
  selectEvidenceWithinBudget,
  type EvidenceFile,
  type EvidenceSelection,
} from "./context-resolver";
import {
  describeUnknownImports,
  extractNamedImports,
  findUnknownImports,
} from "./export-check";
import {
  MAX_OBJECTIVE_EVIDENCE_FILES,
  extractRepositoryPaths,
  formatObjectiveEvidence,
  type ObjectiveEvidenceFile,
} from "./objective-evidence";
import {
  BUILDER_TOOL_DEFINITIONS,
  MAX_BUILDER_TOOL_ROUNDS,
  createBuilderToolRunner,
  shieldedPathsForTurn,
} from "./builder-tools";
import type { ChatCompletionResult, ChatWithToolsOptions } from "@/core/llm/types";
import {
  applyEditResponse,
  EDIT_BLOCK_FORMAT,
  PatchEditError,
} from "./patch-edit";

/**
 * Builder Runtime v0 — de eerste versie van de Builder-rol die daadwerkelijk
 * bestanden aanpast, in plaats van alleen een plan te beschrijven (zoals de
 * oudere, tekst-only uitvoering in role-runtime.ts deed).
 *
 * Werkwijze, in lijn met de architectuurbeslissing dat agents nooit
 * rechtstreeks bestanden op de pc van de eigenaar aanraken: de Builder werkt
 * uitsluitend via de GitHub-repository. Hij leest de actuele bestandsboom en
 * de betrokken bestanden op via de GitHub API, laat een LLM de nieuwe inhoud
 * bepalen, en zet die klaar op de vaste werkbranch van de missie met een
 * pull request. Er wordt nooit rechtstreeks naar de standaardbranch
 * geschreven — de eigenaar beoordeelt en merget de pull request zelf, er
 * gebeurt niets automatisch.
 *
 * Elke missie heeft één stabiele werkbranch (zie mission-branch.ts en
 * ensureMissionBranch hieronder): een tweede toewijzing van dezelfde missie
 * bouwt daarop voort en voegt haar commits toe aan de al openstaande pull
 * request, in plaats van vanaf de standaardbranch opnieuw te beginnen.
 *
 * Bewust beperkt (v0), zelfde geest als de rest van Mission Engine V2:
 * - maximaal 8 bestanden per toewijzing;
 * - geen automatische QA-beoordeling van de wijziging (successCriteriaResults
 *   blijft leeg, net als bij de oude Role Runtime — dat is werk voor een
 *   toekomstige QA-rol);
 * NIET MEER WAAR sinds stap 17: hier stond dat de Director de inhoud van dit
 * resultaat niet terugziet bij een volgende beslissing, en dat handmatig
 * controleren op GitHub daarom altijd nodig bleef. Sinds de Director Evidence
 * Upgrade krijgt hij wél de samenvatting van elke eerdere toewijzing te zien,
 * plus de stand van de pull request inclusief CI-uitkomst (zie
 * director-evidence.ts). Een toelichting die achterloopt liegt in twee
 * richtingen, vandaar deze correctie in plaats van stille verwijdering.
 */

const MAX_FILES_PER_ASSIGNMENT = 8;
const MAX_TREE_LENGTH = 20_000;
// GEVONDEN ROOT CAUSE (live, via de CSS-missie): deze grens stond op 20.000
// tekens uit de tijd dat writeFiles() de inhoud van ALLE bestanden van een
// toewijzing (tot MAX_FILES_PER_ASSIGNMENT = 8 stuks) in één gedeelde prompt
// samenvoegde — toen moest elk bestand een klein deel van de totale ruimte
// delen. Sinds writeSingleFile() per bestand een eigen aanroep doet, geldt
// deze grens nog maar voor één bestand tegelijk, maar de waarde was nooit
// meegeschaald.
//
// Het gevolg: globals.css is 37.915 tekens groot. Met de oude grens van
// 20.000 werd bijna de helft (17.915 tekens) van het bestand stilzwijgend
// afgekapt VOORDAT de LLM de opdracht ("huidige inhoud van dit bestand")
// te zien kreeg. De LLM heeft dus nooit "onzorgvuldig" bestaande CSS laten
// vallen — hij heeft simpelweg nooit geweten dat die CSS bestond, en
// "reproduceerde" trouw precies wat hem wél werd voorgelegd. Dat verklaart
// exact welke stukken verdwenen (alles voorbij teken 20.000) toen QA een
// massale, ogenschijnlijk willekeurige verwijdering van bestaande CSS
// constateerde.
//
// Om dit structureel onmogelijk te maken (niet alleen minder waarschijnlijk)
// is dit niet zomaar een hoger getal: zie de expliciete controle in
// writeSingleFile() hieronder die de toewijzing hard laat stoppen zodra een
// bestand toch nog groter is dan deze grens, in plaats van het stilzwijgend
// af te kappen. Zo kán een LLM nooit meer een onvolledige weergave van een
// bestaand bestand als "de volledige huidige inhoud" gepresenteerd krijgen.
// 300.000 tekens (~75.000-100.000 tokens) past ruim binnen het contextvenster
// van claude-sonnet-5 en is ruim boven wat enig bestand in dit project nu
// haalt.
const MAX_FILE_CONTENT_LENGTH = 300_000;

/**
 * Stap 18 (deel 2): vanaf deze grootte laat de Builder een BESTAAND bestand
 * niet meer volledig herschrijven maar gericht bewerken (zie patch-edit.ts).
 *
 * Waarom een grens en niet altijd bewerken: onder een paar duizend tekens is
 * herschrijven goedkoop en bewezen betrouwbaar — dat pad draait al maanden.
 * De twee kosten die bewerken wegneemt (uitgetypte tokens, en het risico dat
 * er onderweg iets wegvalt) groeien allebei mee met de bestandsgrootte, dus
 * de winst zit bovenin. De risico's van het nieuwe pad — een zoekfragment dat
 * net niet exact klopt — wegen daar ook het lichtst, want juist bij een groot
 * bestand is opnieuw uittypen het duurste alternatief.
 *
 * Nieuwe bestanden worden altijd in hun geheel geschreven: er is niets om in
 * te bewerken.
 */
const PATCH_MODE_MIN_LENGTH = 2_000;

/**
 * Hoe vaak de Builder een bewerking opnieuw mag proberen binnen dezelfde
 * aanroep, wanneer zijn zoekfragment niet exact bleek te kloppen.
 *
 * Eén keer, niet vaker. De tweede poging krijgt de precieze foutmelding mee
 * ("dit fragment kwam niet voor", "dit fragment komt drie keer voor") en dat
 * is meestal genoeg. Lukt het dan nog niet, dan hoort de toewijzing te falen
 * en via de gewone herstellus terug te komen — een lus die hier ter plekke
 * blijft doorproberen verbergt juist dat er iets structureel niet klopt.
 */
const MAX_EDIT_ATTEMPTS = 2;

/**
 * Of dit bestand gericht bewerkt wordt in plaats van volledig herschreven.
 * Geëxporteerd om zonder netwerk te kunnen testen.
 */
export function shouldEditInPlace(currentContent: string | null): boolean {
  return currentContent !== null && currentContent.length >= PATCH_MODE_MIN_LENGTH;
}

/**
 * HET KANAAL VOOR "IK MIS IETS" (14 september 2026)
 *
 * De bewijslaag van stap 10 zegt tegen het model: alleen wat hier staat
 * bestaat, verzin niets. Een model dat zich daaraan houdt en merkt dat er iets
 * ontbreekt, kan dus maar één ding doen — niet leveren. En dat deed het ook,
 * live, vier keer op rij. Alleen had het geen manier om dat te zeggen die wij
 * konden verstaan, dus kwam de boodschap eruit als een parseerfout, en
 * daarna (via de terugval) als een bestand vol proza.
 *
 * Dat was ons gat, niet dat van het model. `INSUFFICIENT_CONTEXT` bestond al,
 * maar alleen de contextresolver kon het opwerpen: structureel, vooraf,
 * op basis van wat wij konden zien. Het model zat op de enige plek waar de
 * échte behoefte zichtbaar wordt — midden in het werk — en had daar geen stem.
 *
 * Vandaar deze afspraak. Eén regel, aan het begin van het antwoord, en de
 * toewijzing stopt met een nette fout die letterlijk vertelt wát er ontbrak.
 * Elroy leest dan in het missiepaneel "de Builder mist X" in plaats van "het
 * antwoord bevat geen enkel bewerkingsblok".
 *
 * Bewust een marker en geen vrije-tekstherkenning: zodra je een weigering uit
 * proza gaat afleiden, ben je aan het raden — en dan haal je vroeg of laat een
 * geldige bestandsinhoud onderuit omdat er toevallig "ontbreekt" in staat.
 */
const MISSING_CONTEXT_MARKER = "ONVOLDOENDE CONTEXT:";

const MISSING_CONTEXT_INSTRUCTION = `Kun je dit niet schrijven omdat je iets nodig hebt wat je hierboven niet ziet staan — een type, een functiesignatuur, de inhoud van een ander bestand? Verzin het dan niet en lever ook geen half werk. Antwoord in plaats daarvan met één regel die begint met "${MISSING_CONTEXT_MARKER}", gevolgd door precies wat je mist en waarom je het nodig hebt. Dat is een geldig antwoord en telt niet als fout.`;

/**
 * Dezelfde regel, maar voor een provider die gereedschap ondersteunt (stap 18,
 * deel 4). De volgorde staat er expliciet in: eerst zelf opzoeken, en pas
 * melden dat je iets mist wanneer het er echt niet blijkt te zijn. Zonder die
 * volgorde is de kans reëel dat het model de makkelijke uitweg pakt en meldt
 * dat het iets mist terwijl het dat gewoon had kunnen opvragen.
 */
const MISSING_CONTEXT_INSTRUCTION_WITH_TOOLS = `Heb je iets nodig wat je hierboven niet ziet staan — een type, een functiesignatuur, de inhoud van een ander bestand? Verzin het dan niet, maar zoek het op met het gereedschap dat je hebt: zoek_bestanden om een pad te vinden, lees_bestand om de echte inhoud te lezen. Doe dat vóórdat je iets schrijft. Blijkt het er daarna écht niet te zijn, antwoord dan met één regel die begint met "${MISSING_CONTEXT_MARKER}", gevolgd door precies wat je mist. Dat is een geldig antwoord en telt niet als fout.`;

/**
 * Geeft de toelichting van het model terug wanneer het aangeeft iets te
 * missen, en anders null.
 *
 * Alleen aan het begin van het antwoord: een marker die halverwege opduikt kan
 * net zo goed onderdeel van de geschreven code of van een uitleg zijn.
 */
export function findMissingContextComplaint(answer: string): string | null {
  const firstMeaningfulLine = answer
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "");

  if (!firstMeaningfulLine?.toUpperCase().startsWith(MISSING_CONTEXT_MARKER)) {
    return null;
  }

  const explanation = firstMeaningfulLine.slice(MISSING_CONTEXT_MARKER.length).trim();

  return explanation || "(het model gaf geen toelichting bij wat het mist)";
}

/**
 * Of dit antwoord er überhaupt uitziet als de inhoud van een codebestand.
 *
 * Aanleiding: de terugval op volledig herschrijven schreef doodleuk een
 * weigering in proza het bestand in. De lege-inhoudcontrole sloeg niet aan,
 * want proza is niet leeg — het resultaat was een `.ts`-bestand met nul
 * exports, dat pas door de importcontrole van stap 18 (deel 3) werd
 * tegengehouden. Dat is één vangnet te laat.
 *
 * Bewust grof: er wordt niet gecontroleerd of de code goed is, alleen of het
 * überhaupt code is. Eén regel die met een gangbaar sleutelwoord begint is
 * genoeg. Alles wat daaronder zit, is vrijwel zeker een zin in plaats van een
 * bestand.
 */
/**
 * Eén modelaanroep voor de Builder, met gereedschap wanneer de provider dat
 * kan en zonder wanneer niet.
 *
 * De terugval is geen nette bijkomstigheid maar de kern van het ontwerp:
 * `chatCompletionWithTools` is optioneel op `LlmProvider`, zodat een provider
 * die het niet ondersteunt exact het gedrag van vóór deze stap houdt in plaats
 * van te breken.
 */
async function askBuilder(
  mission: MissionV2,
  prompt: string,
  tools: ChatWithToolsOptions | null,
): Promise<ChatCompletionResult> {
  const provider = getChatProvider();
  const messages = [{ role: "user" as const, content: prompt }];
  const systemPrompt = buildBuilderSystemPrompt(mission);

  if (tools && provider.chatCompletionWithTools) {
    try {
      return await provider.chatCompletionWithTools(systemPrompt, messages, tools);
    } catch (error) {
      // TERUGVAL ZONDER GEREEDSCHAP (15 september 2026)
      //
      // De allereerste live poging met gereedschap strandde meteen, en niet op
      // iets van ons: OpenAI weigert function tools voor redenerende modellen
      // op de oude chat-API. Dat is opgelost door daar de Responses API te
      // gebruiken (zie openai-provider.ts), maar de les erachter is breder.
      //
      // Gereedschap is een optimalisatie bovenop een pad dat al maanden
      // draait. Een optimalisatie die dat pad kan blokkeren is geen
      // optimalisatie maar een storing — exact dezelfde fout die eerder met de
      // gerichte bewerking is gemaakt (zie EditNotAppliedError hieronder). Een
      // model dat van naam verandert, een provider die zijn API wijzigt, een
      // limiet die anders uitpakt: geen van die dingen hoort een missie te
      // laten vallen.
      //
      // Dus: één keer opnieuw, zonder gereedschap. De Builder heeft dan alleen
      // de gedwongen bewijslaag — precies de situatie van vóór deze stap, die
      // aantoonbaar werkt.
      console.error(
        [
          "Gereedschapsaanroep mislukt; opnieuw geprobeerd zonder gereedschap.",
          `Reden: ${error instanceof Error ? error.message : String(error)}`,
        ].join("\n"),
      );
    }
  }

  return provider.chatCompletion(systemPrompt, messages);
}

/**
 * Bouwt het gereedschap voor ÉÉN SCHRIJFBEURT: lezen en zoeken binnen de
 * missiebranch, en niets anders. Zie builder-tools.ts voor waarom er geen
 * schrijf- of uitvoergereedschap bij zit.
 *
 * Per beurt en niet per toewijzing, omdat `shieldedPaths` per beurt verschilt
 * — zie createBuilderToolRunner voor de regel en de missie die op de oude,
 * te ruime versie strandde.
 */
function buildBuilderTools(
  target: GithubRepoTarget,
  ref: string,
  treePaths: readonly string[],
  shieldedPaths: readonly string[],
): ChatWithToolsOptions {
  return {
    tools: BUILDER_TOOL_DEFINITIONS,
    maxToolRounds: MAX_BUILDER_TOOL_ROUNDS,
    runTool: createBuilderToolRunner({
      treePaths,
      shieldedPaths,
      readFile: async (path) => {
        try {
          return (await getFileContent(target, path, ref))?.content ?? null;
        } catch (error) {
          console.error(`Gereedschap kon "${path}" niet ophalen.`, error);
          return null;
        }
      },
      // Zichtbaar in het serverlogboek: zonder dit is niet te zien of de
      // Builder zijn gereedschap gebruikt, en of hij er iets aan heeft.
      onUse: (toolName, argument, outcome) => {
        console.info(`Builder-gereedschap: ${toolName}("${argument}") -> ${outcome}`);
      },
    }),
  };
}

export function looksLikeSourceCode(path: string, content: string): boolean {
  if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(path)) return true;

  return /^[ \t]*(import|export|const|let|var|function|class|interface|type|enum|async|declare|\/\*|\/\/|#!|@)/m.test(
    content,
  );
}

type AssignmentRecord = MissionV2["assignments"][number];

/**
 * Herkent testbestanden aan hun bestandsnaam (`.test.ts`, `.spec.tsx`, etc.),
 * ongeacht taal/extensie-variant. Gebruikt om deze bestanden speciale
 * behandeling te geven in writeSingleFile() — zie de toelichting daar.
 */
export function isTestFilePath(path: string): boolean {
  return /\.(test|spec)\.(ts|tsx|js|jsx)$/i.test(path);
}

function buildBuilderSystemPrompt(mission: MissionV2): string {
  return [
    "Je bent de Builder-rol binnen The Dost Matrix, een persoonlijk AI-besturingssysteem.",
    `Je werkt aan de missie "${mission.title}" (doel: ${mission.objective}).`,
    "Je past de GitHub-repository van dit project aan door bestanden te lezen en te schrijven; je wijzigingen komen terecht in een pull request die de eigenaar zelf beoordeelt en merget.",
    // Bewust GEEN "antwoord in JSON"-instructie meer hier: dat stond hier
    // vroeger, terwijl geen van de aanroepen in dit bestand nog JSON
    // gebruikt (zie de toelichting bij planFiles/planMetadata/writeSingleFile
    // hieronder). Een systeeminstructie die iets anders zegt dan wat de
    // gebruikersprompt vraagt, is zelf een bron van onbetrouwbaarheid.
    "Volg exact het antwoordformaat dat in de instructie hieronder wordt gevraagd — niet automatisch JSON, tenzij dat expliciet gevraagd wordt.",
    // Eerste verdediging tegen de misser uit PR #64; het vangnet eronder staat
    // in execution-notes.ts. Wat jij op dit moment wel of niet kon draaien is
    // een eigenschap van deze ene aanroep, niet van de code — over een maand
    // leest niemand het meer als iets anders dan een onwaarheid.
    "Schrijf nooit aantekeningen over je eigen werkomgeving in een bestand dat je oplevert: geen opmerkingen over welk gereedschap je had, wat je niet hebt kunnen uitvoeren, of dat er nog geen pull request is. Kon je iets niet, zeg dat dan in je antwoord buiten de bestandsinhoud om. Commentaar in een bestand gaat over de code, nooit over jou.",
  ].join(" ");
}

/**
 * Haalt de waarde van "LABEL: waarde" op de regel waar dat label begint
 * (case-insensitief, ongeacht voorloopspaties). Gebruikt voor korte,
 * één-regelige velden.
 */
function extractLabeledLine(text: string, label: string): string | null {
  const match = text.match(new RegExp(`^[ \\t]*${label}\\s*:\\s*(.*)$`, "im"));
  return match ? match[1].trim() : null;
}

/**
 * Haalt alles op NA "LABEL:" tot het einde van de tekst — voor vrije,
 * eventueel meerregelige velden (zoals een PR-beschrijving) die als
 * laatste in het antwoordformaat staan.
 */
function extractLabeledBlock(text: string, label: string): string | null {
  const match = text.match(new RegExp(`${label}\\s*:`, "i"));
  if (!match || match.index === undefined) return null;
  return text.slice(match.index + match[0].length).trim();
}

function buildAssignmentDescription(mission: MissionV2, assignment: AssignmentRecord): string {
  const lines = [
    `Opdracht: ${assignment.objective}`,
    "",
    "Succescriteria voor deze toewijzing:",
    ...assignment.successCriteria.map((criterion) => `- ${criterion}`),
  ];

  if (mission.constraints.length > 0) {
    lines.push("", "Randvoorwaarden van de missie:");
    lines.push(...mission.constraints.map((constraint) => `- ${constraint}`));
  }

  return lines.join("\n");
}

interface BuilderPlan {
  paths: string[];
  planSummary: string;
}

/** Tekens die Windows in een bestandsnaam weigert. */
const INVALID_PATH_CHARACTERS = /[<>:"|?*\\]/;

/**
 * Leest de door de Builder genoemde bestandslijst uit en maakt er een
 * schone, unieke lijst paden van.
 *
 * GEVONDEN ROOT CAUSE (live, missie "Tests voor de labelfuncties"): de
 * Builder noemde hetzelfde bestand twee keer op de BESTANDEN-regel. Er werd
 * nergens ontdubbeld, dus datzelfde pad kwam twee keer in het plan, werd twee
 * keer geschreven, en de tweede schrijfactie liep vast op GitHub met
 * 422 "Invalid request. \"sha\" wasn't supplied." — bij de eerste schrijfactie
 * bestond het bestand nog niet (geen sha nodig), bij de tweede wel (sha
 * verplicht), maar de sha die was opgehaald vóór het schrijven was leeg.
 *
 * Drie dingen worden hier daarom gedaan, in deze volgorde:
 *
 * 1. Normaliseren. "./x", "/x" en "x" zijn hetzelfde bestand; zonder dit zou
 *    ontdubbelen ze als drie verschillende paden zien en het probleem
 *    blijven bestaan. Ook dubbele schuine strepen binnenin worden platgeslagen.
 * 2. Ontdubbelen, met behoud van de oorspronkelijke volgorde — die volgorde
 *    bepaalt verderop welk bestand eerst geschreven wordt, en dat is niet
 *    willekeurig (niet-testbestanden gaan bewust vóór testbestanden).
 *
 * 3. Onmogelijke bestandsnamen weggooien. In pull request #68 liet de Builder
 *    de BESTANDEN-regel leeg, waarna de regel eronder als pad werd gelezen en
 *    er een bestand "SAMENVATTING:" werd gecommit. Windows weigert zo'n naam,
 *    dus na het mergen zou `git pull` op de pc van de eigenaar vastlopen.
 *
 * De begrenzing op MAX_FILES_PER_ASSIGNMENT gebeurt pas ná het ontdubbelen:
 * anders zou een lijst met duplicaten onbedoeld minder échte bestanden
 * opleveren dan toegestaan.
 */
export function parsePlannedPaths(bestandenLine: string): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];

  for (const entry of bestandenLine.split(",")) {
    const normalized = entry
      .trim()
      .replace(/^\.\/+/, "")
      .replace(/^\/+/, "")
      .replace(/\/{2,}/g, "/");

    if (normalized.length === 0 || seen.has(normalized)) continue;
    if (INVALID_PATH_CHARACTERS.test(normalized)) continue;

    seen.add(normalized);
    paths.push(normalized);
  }

  return paths.slice(0, MAX_FILES_PER_ASSIGNMENT);
}

/**
 * Vraagt welke bestanden de Builder wil aanmaken/aanpassen.
 *
 * GEEN JSON meer (zoals een eerdere versie deed): "planSummary" is vrije,
 * door de LLM geformuleerde tekst — en vrije tekst in een JSON-stringveld
 * loopt tegen precies dezelfde escaping-problemen aan (aanhalingstekens,
 * dubbele punten, regeleindes) die we al eerder bij de bestandsinhoud zelf
 * hebben opgelost door daar JSON te laten varen (zie writeSingleFile). Dit
 * bleek live ook echt mis te gaan: de zustergaanroep planMetadata() met
 * dezelfde JSON-aanpak gaf op een gegeven moment de fout "kon het antwoord
 * niet als JSON lezen" terug, puur omdat de vrije tekst niet JSON-veilig
 * was. In plaats van dat risico ook hier te laten bestaan, gebruikt dit een
 * simpel, labelgebaseerd tekstformaat zonder escaping-eisen.
 */
async function planFiles(
  mission: MissionV2,
  assignment: AssignmentRecord,
  treeText: string,
  usageTracker: UsageTracker,
): Promise<BuilderPlan> {
  const provider = getChatProvider();

  const userPrompt = [
    buildAssignmentDescription(mission, assignment),
    "",
    `Actuele bestandsboom van de repository (ingekort tot ${MAX_TREE_LENGTH} tekens indien nodig):`,
    treeText.slice(0, MAX_TREE_LENGTH),
    "",
    `Geef een lijst van maximaal ${MAX_FILES_PER_ASSIGNMENT} bestandspaden (relatief aan de root van de repository) die je moet aanmaken of aanpassen om deze opdracht te voltooien. Gebruik alleen paden die logisch passen bij de bestaande structuur hierboven.`,
    "",
    "BELANGRIJK: gebruik GEEN JSON. Antwoord EXACT in onderstaand tekstformaat, niets anders (geen markdown-codeblok eromheen, geen uitleg ervoor):",
    "",
    "BESTANDEN: pad/naar/bestand1, pad/naar/bestand2",
    "SAMENVATTING:",
    "(korte beschrijving van je aanpak, mag meerdere regels zijn — dit is de rest van je antwoord)",
  ].join("\n");

  const completion = await provider.chatCompletion(buildBuilderSystemPrompt(mission), [
    { role: "user", content: userPrompt },
  ]);
  usageTracker.add(completion);

  const bestandenLine = extractLabeledLine(completion.content, "BESTANDEN");
  const summaryBlock = extractLabeledBlock(completion.content, "SAMENVATTING");

  const paths = parsePlannedPaths(bestandenLine ?? "");

  if (paths.length === 0) {
    throw new Error("De Builder kon geen bestanden bepalen om aan te passen voor deze opdracht.");
  }

  return {
    paths,
    planSummary: summaryBlock && summaryBlock.length > 0 ? summaryBlock : "Geen samenvatting opgegeven.",
  };
}

interface PlannedFile {
  path: string;
  currentContent: string | null;
  currentSha?: string;
}

interface BuilderFileChange {
  path: string;
  content: string;
}

interface BuilderWriteResult {
  summary: string;
  pullRequestTitle: string;
  pullRequestBody: string;
  files: BuilderFileChange[];
  model: string;
}

interface BuilderMetadata {
  summary: string;
  pullRequestTitle: string;
  pullRequestBody: string;
}

/**
 * Vraagt de samenvattende informatie (summary, PR-titel, PR-body) op bij de
 * LLM — NA het schrijven van de bestanden, niet ervoor.
 *
 * GEVONDEN ROOT CAUSE (live, opnieuw via de CSS-missie): deze aanroep
 * gebeurde eerder VÓÓR writeSingleFile() — dus gebaseerd op alleen het plan
 * (bestandspaden + een korte aanpak-samenvatting), zonder dat de LLM de
 * daadwerkelijk te schrijven bestandsinhoud ooit te zien kreeg. Desondanks
 * werd er in de PR-beschrijving een gedetailleerd "voor/na"-codevoorbeeld
 * gegeven — dat kan op dat moment onmogelijk een feitelijke beschrijving
 * zijn geweest, want de echte inhoud bestond nog niet. QA (die wél de
 * echte diff via de GitHub API bekijkt) constateerde vervolgens dat de
 * daadwerkelijke wijziging er heel anders uitzag dan de PR-beschrijving
 * beweerde — precies het "LLM-verhaal versus werkelijke output"-probleem
 * dat we deze sessie al vaker zijn tegengekomen, nu ontstaan doordat de
 * beschrijving werd geschreven vóórdat er iets was om te beschrijven.
 *
 * Twee onafhankelijke maatregelen hiertegen: (1) deze aanroep gebeurt nu
 * pas NA writeFiles(), zodat de bestanden die worden genoemd ook echt al
 * geschreven zijn; (2) de instructie verbiedt nu expliciet het verzinnen
 * van voor/na-codevoorbeelden in de beschrijving — de echte diff staat toch
 * al op GitHub zelf, dus een tekstuele reconstructie daarvan is overbodig
 * en, zoals nu gebleken, een reëel risico.
 *
 * GEEN JSON: "pullRequestBody" is per definitie vrije tekst (mag
 * aanhalingstekens, dubbele punten, regeleindes bevatten) die niet
 * betrouwbaar in een JSON-stringveld past — dit gaf hier eerder ook al
 * live een storing. Labelgebaseerd tekstformaat zoals planFiles()
 * hierboven, met per veld een eigen fallback.
 */
async function planMetadata(
  mission: MissionV2,
  assignment: AssignmentRecord,
  plan: BuilderPlan,
  writtenFiles: BuilderFileChange[],
  usageTracker: UsageTracker,
): Promise<BuilderMetadata> {
  const provider = getChatProvider();

  const userPrompt = [
    buildAssignmentDescription(mission, assignment),
    "",
    `Jouw plan: ${plan.planSummary}`,
    `Bestanden die je zojuist daadwerkelijk hebt geschreven: ${writtenFiles.map((file) => file.path).join(", ")}`,
    "",
    "Geef samenvattende informatie over de wijziging die je zojuist hebt doorgevoerd.",
    "",
    'BELANGRIJK: beschrijf in gewone taal WAT er is veranderd en WAAROM — gebruik GEEN codevoorbeelden, geen "voor/na"-fragmenten en geen letterlijke regelnummers of code-snippets in je beschrijving. De echte, volledige wijziging is al zichtbaar in de diff van de pull request zelf; een tekstuele reconstructie daarvan voegt niets toe en kan afwijken van wat er echt staat.',
    "",
    "BELANGRIJK: gebruik GEEN JSON — vrije tekst zoals een PR-beschrijving kan aanhalingstekens, dubbele punten en regeleindes bevatten die JSON breken. Antwoord EXACT in onderstaand tekstformaat, niets anders (geen markdown-codeblok eromheen, geen uitleg ervoor):",
    "",
    "SAMENVATTING: (korte beschrijving van wat je hebt gebouwd, één regel)",
    "PR_TITEL: (korte titel voor de pull request, één regel)",
    "PR_BESCHRIJVING:",
    "(beschrijving in gewone taal, geen code — mag meerdere regels bevatten — dit is de rest van je antwoord)",
  ].join("\n");

  const completion = await provider.chatCompletion(buildBuilderSystemPrompt(mission), [
    { role: "user", content: userPrompt },
  ]);
  usageTracker.add(completion);

  const summary = extractLabeledLine(completion.content, "SAMENVATTING");
  const pullRequestTitle = extractLabeledLine(completion.content, "PR_TITEL");
  const pullRequestBody = extractLabeledBlock(completion.content, "PR_BESCHRIJVING");

  return {
    summary: summary && summary.length > 0 ? summary : plan.planSummary,
    pullRequestTitle:
      pullRequestTitle && pullRequestTitle.length > 0
        ? pullRequestTitle
        : `Director: ${mission.title}`,
    pullRequestBody:
      pullRequestBody && pullRequestBody.length > 0 ? pullRequestBody : assignment.objective,
  };
}

interface SingleFileWriteResult {
  content: string;
  model: string;
}

/**
 * Bouwt het extra promptgedeelte voor testbestanden.
 *
 * GEVONDEN ROOT CAUSE (live, via vier opeenvolgende missies — PR #24, #25,
 * #26 en #27): elk bestand werd via writeSingleFile() in een volledig
 * geïsoleerde LLM-aanroep geschreven, die bij een NIEUW bestand alleen
 * "Dit bestand bestaat nog niet — maak het volledig nieuw aan" te zien
 * kreeg. Bij een nieuw testbestand betekende dit dat de LLM de broncode van
 * de module die hij moest testen NOOIT te zien kreeg — hij kende alleen het
 * bestandspad en de missietekst. Het gevolg: verzonnen functienamen
 * (`createOrUpdateFile` in plaats van de echte `upsertFile`), verzonnen
 * argumentvolgordes, en — omdat er ook geen bestaand testbestand als
 * stijlvoorbeeld werd meegegeven — een terugval op Jest-syntax terwijl dit
 * project vitest gebruikt. Dit gebeurde bij VIER van de vier missies met
 * tests, ondanks dat de mission brief telkens expliciet "gebruik vitest"
 * vermeldde: geen hoeveelheid tekstuele instructie lost dit op zolang de
 * daadwerkelijke broncode nooit wordt getoond.
 *
 * De fix: bij een testbestand krijgt de LLM (1) de volledige, daadwerkelijke
 * inhoud van de andere bestanden uit dezelfde toewijzing (dus de module die
 * hij hoogstwaarschijnlijk test, met de ECHTE functienamen en signaturen),
 * (2) een bestaand testbestand uit dit project als stijl-/frameworkvoorbeeld
 * indien er een gevonden kan worden, en (3) een expliciete instructie om
 * nooit een functienaam, parameter of importpad te verzinnen. Zie
 * executeBuilderAssignment() voor hoe siblingFiles/exampleTestFile worden
 * bepaald en waarom niet-testbestanden altijd vóór testbestanden worden
 * geschreven binnen dezelfde toewijzing (zodat siblingFiles altijd de
 * daadwerkelijk NIEUWE inhoud bevat, niet de oude).
 *
 * WAT ER SINDS STAP 10 BIJ IS GEKOMEN (`evidenceFiles`)
 *
 * Die fix hierboven werkte alleen wanneer de te testen module toevallig in
 * DEZELFDE toewijzing werd geschreven. Bij "schrijf tests voor de bestaande
 * functie X" is er geen ander bestand in de toewijzing, bleef siblingFiles
 * leeg, en zag de Builder de code nog steeds niet — precies wat er bij pull
 * request #29 en #30 gebeurde, ondanks de waarschuwing hierboven.
 *
 * `evidenceFiles` sluit dat gat: de module onder test en de bestanden die
 * die module direct importeert, opgezocht in de repository zelf. Zie
 * context-resolver.ts voor hoe die worden gevonden, en resolveTestContext()
 * hieronder voor hoe ze worden opgehaald.
 */
export function buildTestContextBlock(
  siblingFiles: BuilderFileChange[],
  exampleTestFile: { path: string; content: string } | null,
  usesVitest: boolean,
  evidenceFiles: readonly EvidenceFile[] = [],
): string {
  const sections: string[] = [
    "BELANGRIJK — dit is een testbestand. Verzin NOOIT een functienaam, parameter, importpad of returnwaarde: gebruik uitsluitend wat je hieronder daadwerkelijk in de broncode ziet staan. Komt een functie niet voor in de broncode hieronder, dan bestaat hij niet en mag je hem niet gebruiken.",
  ];

  if (usesVitest) {
    sections.push(
      "Dit project gebruikt vitest, niet Jest: importeer describe/it/expect/vi (en indien nodig beforeEach/afterEach/beforeAll/afterAll) altijd expliciet uit 'vitest'. Gebruik nooit jest.*, en gebruik describe/it nooit als impliciete globals zonder import.",
    );
  }

  if (evidenceFiles.length > 0) {
    sections.push(
      "",
      "Volledige, daadwerkelijke inhoud van de module die je test en van de bestanden die die module direct importeert. Dit is BEWIJS: je mag deze bestanden niet wijzigen, maar alle namen, parameters en returnwaarden die je gebruikt moeten hier letterlijk in staan.",
    );
    for (const evidence of evidenceFiles) {
      sections.push(`--- ${evidence.path} ---`, evidence.content, `--- einde ${evidence.path} ---`);
    }
  }

  if (siblingFiles.length > 0) {
    sections.push(
      "",
      "Volledige, daadwerkelijke inhoud van de andere bestanden uit deze toewijzing (dit is vermoedelijk (een deel van) de code die je moet testen — neem functienamen, parameters en returnwaarden hier letterlijk uit over, verzin niets):",
    );
    for (const sibling of siblingFiles) {
      sections.push(`--- ${sibling.path} ---`, sibling.content, `--- einde ${sibling.path} ---`);
    }
  }

  if (exampleTestFile) {
    sections.push(
      "",
      `Ter referentie, een bestaand testbestand uit dit project (${exampleTestFile.path}) — volg hetzelfde testframework en dezelfde stijl (mocking-aanpak, importstructuur):`,
      `--- ${exampleTestFile.path} ---`,
      exampleTestFile.content,
      `--- einde ${exampleTestFile.path} ---`,
    );
  }

  return sections.join("\n");
}

/**
 * Alles wat één testbestand aan bewijs meekrijgt: de bestanden die het
 * daadwerkelijk te zien krijgt, wat er niet in paste, en een stijlvoorbeeld.
 */
export interface BuilderTestContext {
  evidence: EvidenceSelection;
  exampleTestFile: { path: string; content: string } | null;
  /**
   * Stap 18: barrels die zijn vervangen door waar ze naar doorverwijzen. Gaat
   * mee naar het contextmanifest, zodat de Builder weet dat beide paden echt
   * bestaan — hij ziet de inhoud van het doelbestand, terwijl de rest van de
   * codebase via de barrel importeert.
   */
  followedThrough: Array<{ barrelPath: string; targets: string[] }>;
}

/**
 * Verzamelt het bewijs voor één testbestand: de module onder test plus de
 * bestanden die die module direct importeert.
 *
 * Waarom dit hier staat en niet in context-resolver.ts: dit is het enige
 * deel dat GitHub moet aanroepen. Alle beslissingen — wélke module,
 * wélke imports, wát er binnen het budget past — zitten in
 * context-resolver.ts en zijn daar zonder netwerk getest.
 *
 * `hasWritableSources` geeft aan of deze toewijzing zelf al broncode
 * schrijft die het testbestand kan testen (de siblingFiles-situatie). Is dat
 * zo, dan is een ontbrekende module onder test geen probleem: het bewijs
 * komt dan uit de toewijzing zelf. Is dat niet zo en wordt de module ook
 * niet gevonden, dan zou de Builder tegen code moeten testen die hij nooit
 * heeft gezien — en dat is precies het scenario dat we niet meer willen. Er
 * wordt dan gestopt met INSUFFICIENT_CONTEXT in plaats van gegokt.
 */
export async function resolveTestContext(
  target: GithubRepoTarget,
  ref: string,
  testPath: string,
  plannedPaths: readonly string[],
  treePaths: readonly string[],
  hasWritableSources: boolean,
): Promise<BuilderTestContext> {
  const modulePath = findModuleUnderTest(testPath, treePaths);

  if (!modulePath && !hasWritableSources) {
    throw new BuilderContextError(
      "INSUFFICIENT_CONTEXT",
      `Voor het testbestand "${testPath}" is geen bijbehorende module in de repository gevonden, en deze toewijzing schrijft zelf ook geen broncode die getest kan worden. De Builder zou dus moeten testen tegen code die hij nooit heeft gezien. Splits de toewijzing op, of noem het te testen bestand expliciet in de opdracht.`,
    );
  }

  const candidates: EvidenceFile[] = [];
  let followedThrough: Array<{ barrelPath: string; targets: string[] }> = [];

  if (modulePath) {
    const module = await getFileContent(target, modulePath, ref);

    if (!module) {
      throw new BuilderContextError(
        "INSUFFICIENT_CONTEXT",
        `De module onder test ("${modulePath}") staat wel in de bestandenlijst van de branch, maar de inhoud kon niet worden opgehaald. Er wordt gestopt in plaats van door te gaan zonder die inhoud.`,
      );
    }

    candidates.push({ path: modulePath, content: module.content });

    // Eén laag diep: de bestanden waar de module zelf tegenaan praat.
    // Bestanden die deze toewijzing al schrijft blijven eruit — die komen
    // langs siblingFiles binnen, met hun NIEUWE inhoud in plaats van de oude.
    const directImports = resolveDirectImports(modulePath, module.content, treePaths).filter(
      (importPath) => !plannedPaths.includes(importPath),
    );

    const fetched = new Map<string, string>();

    for (const importPath of directImports) {
      const imported = await getFileContent(target, importPath, ref);
      if (imported) fetched.set(importPath, imported.content);
    }

    // Stap 18: nu de inhoud er is, kan pas blijken dat een van die bestanden
    // alleen maar doorverwijst. Die wordt vervangen door waar hij naar wijst
    // (geen extra laag, een ruil), en voor type-imports komt er één hop bij.
    // Zie de toelichting bij refineEvidenceImports in context-resolver.ts.
    const refined = refineEvidenceImports({
      modulePath,
      moduleSource: module.content,
      directImports,
      sources: fetched,
      treePaths,
    });

    const replacedBarrels = new Set(
      refined.replacements.map((replacement) => replacement.barrelPath),
    );

    const extraPaths = [
      ...refined.replacements.flatMap((replacement) => replacement.targets),
      ...refined.additional,
    ].filter((path) => !plannedPaths.includes(path) && !fetched.has(path));

    for (const path of extraPaths) {
      const extra = await getFileContent(target, path, ref);
      if (extra) fetched.set(path, extra.content);
    }

    // Volgorde is belangrijkheid: waar een barrel naar doorverwijst eerst
    // (dat is de vorm die de Builder nodig heeft), dan de gewone directe
    // imports, en de type-hop achteraan — die gaat dus alleen mee als er
    // binnen het budget nog ruimte over is.
    const ordered = [
      ...refined.replacements.flatMap((replacement) => replacement.targets),
      ...directImports.filter((path) => !replacedBarrels.has(path)),
      ...refined.additional,
    ];

    const alreadyAdded = new Set<string>([modulePath]);

    for (const path of ordered) {
      if (alreadyAdded.has(path)) continue;

      const content = fetched.get(path);
      if (!content) continue;

      alreadyAdded.add(path);
      candidates.push({ path, content });
    }

    followedThrough = refined.replacements;
  }

  const evidence = selectEvidenceWithinBudget(candidates);

  let exampleTestFile: { path: string; content: string } | null = null;
  const examplePath = findExampleTestFile(testPath, treePaths, plannedPaths);

  if (examplePath) {
    const example = await getFileContent(target, examplePath, ref);
    if (example) exampleTestFile = { path: examplePath, content: example.content };
  }

  return { evidence, exampleTestFile, followedThrough };
}

/**
 * Verwijdert een eventueel markdown-codeblok (```taal ... ```) rondom de
 * volledige inhoud van het antwoord — voor het geval het model, ondanks de
 * instructie om dat niet te doen, de bestandsinhoud toch in een codeblok
 * verpakt. Alleen een codeblok dat het HELE antwoord omvat wordt eraf
 * gehaald; bij twijfel (bijvoorbeeld meerdere codeblokken) wordt de tekst
 * onaangeroerd gelaten, om nooit per ongeluk echte bestandsinhoud te
 * verminken.
 */
function stripSurroundingCodeFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/);
  return match ? match[1] : trimmed;
}

/**
 * Restpunt (7 september 2026): twee van de twee door de Builder geschreven
 * testbestanden (PR #40, PR #54) eindigden zonder afsluitende regelovergang.
 * QA viel er elke keer terecht over — terecht cosmetisch genoemd, maar het
 * kostte wel elke keer opnieuw aandacht. De instructie in writeSingleFile()
 * vraagt de LLM te schrijven "van de allereerste tot de allerlaatste regel",
 * maar dat een bestand met een newline eindigt is een editor-/POSIX-conventie,
 * geen eigenschap die uit die instructie volgt. Dit hoort dus niet in de
 * schrijfroutine van de Builder als hoop dat het model het goed doet, maar
 * als iets wat de code zelf afdwingt — vandaar hier, niet in de prompt.
 */
export function ensureTrailingNewline(content: string): string {
  return content.endsWith("\n") ? content : `${content}\n`;
}

/**
 * Laat de Builder een bestaand bestand gericht bewerken in plaats van
 * overtypen, en past die bewerkingen deterministisch toe (stap 18, deel 2).
 *
 * De enige reden dat hier een herkansing zit: de faalstand van dit pad is heel
 * specifiek en heel goed uit te leggen. Een zoektekst die net niet klopt —
 * een spatie te veel, een aanhalingsteken anders — is met de precieze
 * foutmelding erbij meestal in één keer recht te zetten. Die herkansing kost
 * één modelaanroep; hem overslaan kost Elroy een hele ronde van uitpakken,
 * testen, committen en pushen.
 *
 * Eén herkansing, niet meer. Blijft het misgaan, dan klopt er iets
 * structureels niet en heeft nóg een poging met dezelfde methode geen zin —
 * dan valt de aanroeper terug op het volledige pad (zie
 * `EditNotAppliedError` hieronder).
 */
/**
 * De gerichte bewerking is niet toegepast gekregen. Een eigen foutsoort, en
 * niet zomaar een Error: alleen híérop mag de aanroeper terugvallen op het
 * volledige pad. Andere fouten uit `editFileInPlace` — zoals de weigering om
 * een bestand leeg te maken — zijn inhoudelijke bezwaren en horen gewoon door
 * te slaan.
 */
export class EditNotAppliedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EditNotAppliedError";
  }
}

async function editFileInPlace(
  mission: MissionV2,
  file: PlannedFile,
  userPrompt: string,
  currentContent: string,
  usageTracker: UsageTracker,
  tools: ChatWithToolsOptions | null,
): Promise<SingleFileWriteResult> {
  let lastFailure: PatchEditError | null = null;
  let lastAnswer = "";

  for (let attempt = 1; attempt <= MAX_EDIT_ATTEMPTS; attempt += 1) {
    const prompt = lastFailure
      ? [
          userPrompt,
          "",
          "LET OP: je vorige poging kon niet worden toegepast.",
          `Reden: ${lastFailure.message}`,
          "",
          "Dit was je vorige antwoord:",
          "---",
          lastAnswer.slice(0, 4_000),
          "---",
          "",
          "Geef opnieuw bewerkingsblokken. Controleer daarbij letterlijk, teken voor teken, dat je zoektekst zó in de huidige inhoud hierboven staat, en dat hij daar precies één keer voorkomt.",
        ].join("\n")
      : userPrompt;

    const completion = await askBuilder(mission, prompt, tools);
    usageTracker.add(completion);
    lastAnswer = completion.content;

    // Zegt het model dat het iets mist, dan is dat een antwoord en geen fout.
    // Niet herkansen en niet terugvallen: nog een keer vragen levert dezelfde
    // terechte weigering op, en het volledige pad heeft exact hetzelfde
    // probleem.
    const missing = findMissingContextComplaint(completion.content);

    if (missing) {
      throw new BuilderContextError(
        "INSUFFICIENT_CONTEXT",
        `De Builder kon "${file.path}" niet schrijven omdat hij informatie mist: ${missing} Noem het ontbrekende bestand of type expliciet in de opdracht — bestanden die de opdracht met naam noemt worden automatisch meegestuurd (zie objective-evidence.ts).`,
      );
    }

    try {
      const content = applyEditResponse(currentContent, completion.content);

      // Een bewerking die het bestand leegmaakt is vrijwel zeker niet wat er
      // bedoeld was, en is precies het soort verlies dat deze stap moet
      // voorkomen. Liever hier stoppen dan een leeg bestand committen.
      if (content.trim() === "") {
        throw new Error(
          `De bewerking van "${file.path}" zou het bestand helemaal leegmaken. Dat wordt geweigerd; wil je het bestand echt verwijderen, dan hoort dat een expliciete opdracht te zijn.`,
        );
      }

      return { content: ensureTrailingNewline(content), model: completion.model };
    } catch (error) {
      if (!(error instanceof PatchEditError)) {
        throw error;
      }

      lastFailure = error;

      // Naar het serverlogboek, want de foutmelding in de UI is te smal voor
      // het antwoord zelf — en juist dat antwoord laat zien wat het model
      // dacht te citeren.
      console.error(
        [
          `Bewerking van "${file.path}" mislukt (poging ${attempt} van ${MAX_EDIT_ATTEMPTS}).`,
          `Code: ${error.code}`,
          `Reden: ${error.message}`,
          `Ruwe antwoord van het model:\n${completion.content}`,
        ].join("\n"),
      );
    }
  }

  throw new EditNotAppliedError(
    `De Builder kreeg de bewerking van "${file.path}" na ${MAX_EDIT_ATTEMPTS} pogingen niet toegepast. Laatste reden: ${lastFailure?.message ?? "onbekend"} Bekijk de terminal van "npm run dev" voor het volledige antwoord.`,
  );
}

/**
 * Laat de LLM precies één bestand schrijven.
 *
 * Twee wegen, afhankelijk van wat er al staat. Een nieuw bestand, of een klein
 * bestaand bestand, wordt in zijn geheel geschreven — dat pad staat hieronder
 * en draait ongewijzigd. Een bestaand bestand vanaf PATCH_MODE_MIN_LENGTH gaat
 * sinds stap 18 (deel 2) via `editFileInPlace` hierboven: dan levert het model
 * alleen de plekken die veranderen, en blijft de rest per definitie staan.
 *
 * Waarom per bestand een eigen aanroep, in plaats van één aanroep voor de
 * hele toewijzing (zoals de vorige versie deed): bij meerdere bestanden in
 * één toewijzing (bijvoorbeeld een component + een CSS-bestand) moest de
 * LLM voorheen de volledige inhoud van ALLE bestanden samen binnen één
 * tokenplafond (MAX_OUTPUT_TOKENS) teruggeven. Door dit werk op te splitsen
 * in één aanroep per bestand, blijft het benodigde tokenbudget per aanroep
 * gelijk ongeacht hoeveel bestanden de toewijzing bevat.
 *
 * Waarom GEEN ===FILE===/===ENDFILE===-markeringen meer (zoals een eerdere
 * versie deed): die markeringen waren alleen nodig om meerdere bestanden in
 * één antwoord van elkaar te scheiden. Nu elke aanroep hier al maar één
 * bestand betreft, is dat niet meer nodig — en die markeringen bleken juist
 * zelf een bron van fouten: bij een lang bestand (bijvoorbeeld een CSS-
 * bestand van 20K+ tekens) bleek het model soms de hele inhoud correct te
 * schrijven maar de afsluitende ===ENDFILE===-regel simpelweg te vergeten
 * (bevestigd via logging: stop_reason "end_turn", dus het model was gewoon
 * klaar — dit was GEEN tokenlimiet-probleem). Door in plaats daarvan het
 * volledige antwoord zelf als bestandsinhoud te behandelen, is er geen
 * afsluitmarkering meer die vergeten kán worden.
 */
async function writeSingleFile(
  mission: MissionV2,
  assignment: AssignmentRecord,
  plan: BuilderPlan,
  file: PlannedFile,
  usageTracker: UsageTracker,
  siblingFiles: BuilderFileChange[],
  testContext: BuilderTestContext | null,
  usesVitest: boolean,
  objectiveEvidence: readonly ObjectiveEvidenceFile[],
  tools: ChatWithToolsOptions | null,
): Promise<SingleFileWriteResult> {

  // Hard stoppen in plaats van stilzwijgend afkappen wanneer een bestaand
  // bestand groter is dan MAX_FILE_CONTENT_LENGTH. Dit is de kern van de fix
  // voor een live geconstateerde regressie: door eerder gewoon te knippen
  // (.slice(0, MAX_FILE_CONTENT_LENGTH)) kreeg de LLM een ONVOLLEDIGE
  // weergave van globals.css te zien alsof het de volledige, huidige inhoud
  // was — met als gevolg dat de "volledige nieuwe inhoud" die de LLM
  // teruggaf braaf overeenkwam met wat hem getoond werd, maar het gedeelte
  // voorbij de afkapgrens (bijna de helft van het bestand) gewoon miste.
  // QA ving dat gelukkig af, maar de juiste, structurele fix is dat dit
  // scenario helemaal niet meer kán ontstaan: als een bestand ooit groter
  // wordt dan wat we betrouwbaar in één keer kunnen meegeven, moet de
  // toewijzing expliciet falen (en dus actief/herprobeerbaar blijven, net
  // als andere Builder-fouten) in plaats van de LLM een vervalste "volledige
  // inhoud" voor te schotelen.
  if (file.currentContent !== null && file.currentContent.length > MAX_FILE_CONTENT_LENGTH) {
    throw new Error(
      `Bestand "${file.path}" is te groot om veilig in één keer te laten herschrijven (${file.currentContent.length} tekens, limiet ${MAX_FILE_CONTENT_LENGTH}). Om te voorkomen dat de Builder een onvolledige kopie van dit bestand als "volledige inhoud" gepresenteerd krijgt en daardoor per ongeluk bestaande inhoud laat verdwijnen — precies wat er eerder gebeurde met globals.css — wordt hier bewust gestopt in plaats van het bestand stilzwijgend af te kappen.`,
    );
  }

  const status =
    file.currentContent === null ? "NIEUW BESTAND (bestaat nog niet)" : "BESTAAND BESTAND";
  const currentContentBlock =
    file.currentContent === null
      ? "Dit bestand bestaat nog niet — maak het volledig nieuw aan."
      : `Huidige inhoud van dit bestand:\n---\n${file.currentContent}\n---`;

  const otherPaths = plan.paths.filter((path) => path !== file.path);

  const testContextBlock = testContext
    ? buildTestContextBlock(
        siblingFiles,
        testContext.exampleTestFile,
        usesVitest,
        testContext.evidence.included,
      )
    : "";

  // Het manifest staat bewust bovenaan, vóór de opdracht zelf: het is geen
  // verantwoording achteraf maar de regel waaronder de rest gelezen moet
  // worden. Alleen wat hier genoemd staat bestaat; de rest niet.
  const manifestBlock = testContext
    ? buildContextManifest({
        writablePaths: plan.paths,
        evidence: testContext.evidence,
        examplePath: testContext.exampleTestFile?.path ?? null,
        followedThrough: testContext.followedThrough,
      })
    : "";

  // Stap 18 (deel 2): een bestaand bestand van enige omvang wordt gericht
  // bewerkt in plaats van volledig overgetypt. Zie PATCH_MODE_MIN_LENGTH
  // hierboven voor waarom er een grens zit, en patch-edit.ts voor het formaat.
  const editInPlace = shouldEditInPlace(file.currentContent);

  const editInstructionLines = [
    "Dit bestand bestaat al en is te groot om verantwoord over te typen. Geef daarom NIET de volledige inhoud terug, maar uitsluitend de plekken die veranderen, als één of meer bewerkingsblokken in exact dit formaat:",
    "",
    EDIT_BLOCK_FORMAT,
    "",
    "Regels die strikt gelden:",
    "- Neem de zoektekst LETTERLIJK over uit de huidige inhoud hierboven, inclusief inspringing, aanhalingstekens en leestekens. Wijkt er één teken af, dan mislukt de bewerking.",
    "- Kies de zoektekst zó dat hij precies één keer in het bestand voorkomt. Is een regel niet uniek, neem er dan omliggende regels bij tot het geheel uniek is.",
    "- Gebruik meerdere blokken wanneer je op meerdere plekken iets wijzigt; ze worden op volgorde toegepast.",
    "- Alles wat je niet noemt blijft ongewijzigd. Je hoeft dus niets te herhalen om het te behouden.",
    "- Laat het vervangdeel leeg om het gevonden stuk te verwijderen.",
    "- Geef ALLEEN bewerkingsblokken. Geef nooit het hele bestand terug, ook niet als de wijziging klein is.",
    tools ? MISSING_CONTEXT_INSTRUCTION_WITH_TOOLS : MISSING_CONTEXT_INSTRUCTION,
  ];

  const fullContentInstructionLines = [
    "Geef de VOLLEDIGE nieuwe inhoud van dit ene bestand terug (niet alleen het verschil). Schrijf productiekwaliteit code die aansluit bij de bestaande stijl.",
    "",
    "BELANGRIJK: je antwoord IS de nieuwe bestandsinhoud, van de allereerste tot de allerlaatste regel — niets ervoor, niets erna. Geen markdown-codeblok (geen ``` eromheen), geen uitleg, geen inleidende zin zoals \"Hier is de inhoud:\", geen ===FILE===- of andere markeringen. Begin direct met de eerste regel van het bestand en stop na de laatste regel.",
    "",
    tools ? MISSING_CONTEXT_INSTRUCTION_WITH_TOOLS : MISSING_CONTEXT_INSTRUCTION,
  ];

  const objectiveEvidenceBlock = formatObjectiveEvidence(objectiveEvidence);

  const buildUserPrompt = (instructionLines: readonly string[]): string =>
    [
      manifestBlock,
      buildAssignmentDescription(mission, assignment),
      "",
      `Jouw plan: ${plan.planSummary}`,
      otherPaths.length > 0
        ? `Andere bestanden die in dezelfde toewijzing worden aangepast (schrijf die hier NIET — dat gebeurt in aparte stappen): ${otherPaths.join(", ")}`
        : "",
      "",
      `Je schrijft nu UITSLUITEND het bestand "${file.path}" (${status}).`,
      currentContentBlock,
      objectiveEvidenceBlock,
      testContextBlock,
      "",
      ...instructionLines,
    ]
      .filter((line) => line !== "")
      .join("\n");

  if (editInPlace) {
    try {
      return await editFileInPlace(
        mission,
        file,
        buildUserPrompt(editInstructionLines),
        // Op dit punt staat vast dat het bestand bestaat — shouldEditInPlace
        // geeft alleen true bij een niet-lege currentContent.
        file.currentContent as string,
        usageTracker,
        tools,
      );
    } catch (error) {
      if (!(error instanceof EditNotAppliedError)) throw error;

      // TERUGVAL OP HET VOLLEDIGE PAD (14 september 2026)
      //
      // Hiervóór stierf de hele toewijzing hier. Dat is precies wat er live
      // gebeurde: een missie strandde vier pogingen achter elkaar op "het
      // antwoord bevat geen enkel bewerkingsblok", op een bestand van 3 kB
      // waar de missie ervóór wél in was geslaagd.
      //
      // Dat is de verkeerde afloop. De gerichte bewerking is een optimalisatie
      // bovenop een pad dat al maanden betrouwbaar draait; lukt de
      // optimalisatie niet, dan hoort het oude pad het over te nemen in plaats
      // van dat de missie stilvalt. De redenering achter MAX_EDIT_ATTEMPTS
      // gaat over nóg een poging met DEZELFDE methode — dat heeft geen zin.
      // Overstappen op een andere methode is iets anders.
      //
      // Waarom hier geen extra bovengrens op de bestandsgrootte: die staat er
      // al. MAX_FILE_CONTENT_LENGTH weigert bovenaan deze functie elk bestand
      // dat te groot is om verantwoord in één keer te herschrijven, dus alles
      // wat hier komt past per definitie in het volledige pad.
      //
      // Zichtbaarheid is wel voorwaarde: gebeurt dit vaak, dan is er iets mis
      // met het bewerkingsformaat zelf, en dat mag niet onder een geslaagde
      // missie verdwijnen.
      console.error(
        [
          `Gerichte bewerking van "${file.path}" opgegeven; teruggevallen op het volledig herschrijven van het bestand.`,
          `Reden: ${error.message}`,
        ].join("\n"),
      );
    }
  }

  const completion = await askBuilder(
    mission,
    buildUserPrompt(fullContentInstructionLines),
    tools,
  );
  usageTracker.add(completion);

  const rawContent = stripSurroundingCodeFence(completion.content);

  if (!rawContent) {
    // Log het echte antwoord naar de terminal van "npm run dev" — zo
    // hoeven we bij een onverwachte lege inhoud niet te gissen naar de
    // oorzaak, maar kunnen we het letterlijk zien.
    console.error(
      [
        `Builder-antwoord voor "${file.path}" was leeg na verwerking.`,
        `stop_reason: ${completion.stopReason ?? "onbekend"}`,
        `Ruwe lengte van het antwoord: ${completion.content.length} tekens.`,
      ].join("\n"),
    );

    const reasonHint =
      completion.stopReason === "max_tokens"
        ? `het antwoord werd afgekapt door het tokenplafond (ontving ${completion.content.length} tekens voordat het stopte)`
        : `het model gaf zelf een leeg antwoord terug (stop_reason: ${completion.stopReason ?? "onbekend"})`;

    throw new Error(
      `De Builder gaf geen bestandsinhoud terug voor "${file.path}": ${reasonHint}. Bekijk de terminal van "npm run dev" voor meer details.`,
    );
  }

  const missing = findMissingContextComplaint(completion.content);

  if (missing) {
    throw new BuilderContextError(
      "INSUFFICIENT_CONTEXT",
      `De Builder kon "${file.path}" niet schrijven omdat hij informatie mist: ${missing} Noem het ontbrekende bestand of type expliciet in de opdracht — bestanden die de opdracht met naam noemt worden automatisch meegestuurd (zie objective-evidence.ts).`,
    );
  }

  // Vormcontrole: een antwoord dat nergens op code lijkt, mag geen
  // bestandsinhoud worden. Zie looksLikeSourceCode hierboven voor de live
  // misser waaruit dit voortkomt — een weigering in proza die als `.ts`-
  // bestand werd weggeschreven.
  if (!looksLikeSourceCode(file.path, rawContent)) {
    console.error(
      [
        `Builder-antwoord voor "${file.path}" ziet er niet uit als broncode; geweigerd.`,
        `Ruwe antwoord van het model:\n${completion.content}`,
      ].join("\n"),
    );

    throw new Error(
      `Het antwoord van de Builder voor "${file.path}" ziet er niet uit als de inhoud van een codebestand — er staat geen enkele regel in die met een gangbaar sleutelwoord begint. Het antwoord is daarom niet weggeschreven. Dit gebeurt meestal wanneer het model uitleg geeft in plaats van code; het volledige antwoord staat in het serverlogboek.`,
    );
  }

  // Opruiming, geen weigering: aantekeningen van de Builder over zijn eigen
  // werkomgeving horen niet in een bestand dat blijft staan, maar de code
  // eromheen is goed en een missie laten falen op een opmerking kost een hele
  // lus voor iets wat hier in één stap weg is. Zie execution-notes.ts voor de
  // live misser (PR #64) en voor waarom dit vangnet bewust terughoudend is.
  const { content: cleanedContent, removed } = stripExecutionNotes(rawContent);

  if (removed.length > 0) {
    console.warn(
      [
        `Builder-antwoord voor "${file.path}" bevatte ${removed.length} aantekening(en) over zijn eigen uitvoering; verwijderd vóór het wegschrijven.`,
        ...removed,
      ].join("\n"),
    );
  }

  return { content: ensureTrailingNewline(cleanedContent), model: completion.model };
}

/**
 * Hoeveel bestanden er hooguit worden opgehaald om de importcontrole te doen.
 *
 * Een toewijzing raakt hooguit acht bestanden, en die importeren er samen
 * zelden meer dan een handvol. De grens staat er voor het uitzonderlijke
 * geval: een controle die zichzelf tot tientallen GitHub-aanroepen uitbreidt,
 * kost meer dan hij waard is. Wordt de grens geraakt, dan worden de
 * overgebleven imports simpelweg niet gecontroleerd — zwijgen bij twijfel,
 * zoals de rest van export-check.ts.
 */
const MAX_IMPORT_CHECK_FETCHES = 20;

/**
 * Stap 18 (deel 3): weigert door te gaan wanneer de zojuist geschreven code
 * een naam importeert die nergens geëxporteerd wordt.
 *
 * Draait vóór de commit, dus bij een probleem is er nog niets naar GitHub
 * geschreven. De toewijzing faalt dan met een melding die zegt wat er niet
 * bestaat én wat er wél is — precies wat de herstellus nodig heeft om een
 * gerichte tweede poging te doen, in plaats van dezelfde opdracht nog eens.
 *
 * De nieuw geschreven inhoud gaat vóór op wat er in de repository staat. Een
 * testbestand dat een functie importeert die in dezelfde toewijzing pas wordt
 * aangemaakt, hoort niet te struikelen over het feit dat die functie nog niet
 * gemerged is.
 */
async function assertImportedNamesExist(
  target: GithubRepoTarget,
  ref: string,
  treePaths: readonly string[],
  writtenFiles: readonly BuilderFileChange[],
): Promise<void> {
  const sources = new Map<string, string>();
  for (const file of writtenFiles) {
    sources.set(file.path, file.content);
  }

  const resolve = (fromPath: string, specifier: string) =>
    resolveImportSpecifier(fromPath, specifier, treePaths);

  // Eerst verzamelen wat er nog ontbreekt, dan pas ophalen: zo blijft het
  // aantal GitHub-aanroepen begrensd en voorspelbaar.
  const needed = new Set<string>();

  for (const file of writtenFiles) {
    for (const imported of extractNamedImports(file.content)) {
      const targetPath = resolve(file.path, imported.specifier);
      if (targetPath && !sources.has(targetPath)) needed.add(targetPath);
    }
  }

  for (const path of Array.from(needed).slice(0, MAX_IMPORT_CHECK_FETCHES)) {
    try {
      const existing = await getFileContent(target, path, ref);
      if (existing) sources.set(path, existing.content);
    } catch {
      // Niet kunnen ophalen is geen bewijs van een fout. Dit bestand wordt
      // dan gewoon niet gecontroleerd.
    }
  }

  const problems = writtenFiles.flatMap((file) =>
    findUnknownImports({
      path: file.path,
      source: file.content,
      resolve,
      readSource: (path) => sources.get(path) ?? null,
    }),
  );

  if (problems.length === 0) return;

  console.error(
    ["Importcontrole afgekeurd vóór commit.", describeUnknownImports(problems)].join("\n"),
  );

  throw new Error(describeUnknownImports(problems));
}

/**
 * Haalt de inhoud op van de bestanden die de opdracht met naam noemt.
 *
 * WAAROM HIER NIET MEER OP DE SCHRIJFLIJST GEFILTERD WORDT (20 september 2026)
 *
 * Hiervóór stond hier een filter dat elk bestand oversloeg dat de toewijzing
 * zelf schrijft, met als reden: dat ziet de Builder toch al als "huidige
 * inhoud" of als sibling. Dat klopt alleen voor de beurt waarin dat bestand
 * aan de beurt ís. In de beurten ervóór zag hij het helemaal niet, ook niet
 * als de opdracht hem letterlijk opdroeg het te lezen — en dat is precies hoe
 * de missie "Wachttijd op eigenaarsantwoord berekenen" strandde.
 *
 * Het filteren gebeurt nu per beurt, in writeFiles(), op dezelfde
 * `shieldedPaths` die ook het gereedschap gebruikt. Daar is wél bekend welk
 * bestand op dat moment geschreven wordt. Deze functie verzamelt dus
 * eenvoudigweg alles wat de opdracht noemt.
 *
 * Faalt het ophalen, dan wordt dat bestand overgeslagen en gaat de rest
 * gewoon door — dezelfde fail-open lijn als de rest van de bewijslaag. Een
 * missie hoort niet stil te vallen omdat één leesbestand even onbereikbaar is.
 */
async function gatherObjectiveEvidence(
  target: GithubRepoTarget,
  ref: string,
  objectiveText: string,
  treePaths: readonly string[],
  extraBudget: number,
): Promise<ObjectiveEvidenceFile[]> {
  // Ruimer ophalen dan er per beurt meegaat. Het afschermen gebeurt nu pas in
  // writeFiles(), en daar valt per beurt hoogstens `extraBudget` bestanden af
  // (het bestand dat geschreven wordt plus de al geschreven siblings). Zonder
  // die marge zou een genoemd bestand dat toevallig ook geschreven wordt een
  // van de vier plekken opsouperen en een ánder genoemd bestand verdringen —
  // stil, en precies het soort verlies waar dit bestand tegen bedoeld is.
  // De echte grens van MAX_OBJECTIVE_EVIDENCE_FILES wordt daar toegepast.
  const mentioned = extractRepositoryPaths(
    objectiveText,
    treePaths,
    MAX_OBJECTIVE_EVIDENCE_FILES + extraBudget,
  );

  const files: ObjectiveEvidenceFile[] = [];

  for (const path of mentioned) {
    try {
      const file = await getFileContent(target, path, ref);
      if (file) files.push({ path, content: file.content });
    } catch (error) {
      console.error(
        `Bestand "${path}" uit de opdracht kon niet worden opgehaald; overgeslagen.`,
        error,
      );
    }
  }

  return files;
}

async function writeFiles(
  mission: MissionV2,
  assignment: AssignmentRecord,
  plan: BuilderPlan,
  plannedFiles: PlannedFile[],
  usageTracker: UsageTracker,
  testContextByPath: ReadonlyMap<string, BuilderTestContext>,
  usesVitest: boolean,
  objectiveEvidence: readonly ObjectiveEvidenceFile[],
  buildTools: (shieldedPaths: readonly string[]) => ChatWithToolsOptions | null,
): Promise<BuilderWriteResult> {
  const files: BuilderFileChange[] = [];
  let model = "";

  // plannedFiles staat altijd met niet-testbestanden eerst (zie
  // executeBuilderAssignment) — daardoor bevat `files` op het moment dat een
  // testbestand aan de beurt is altijd al de daadwerkelijk NIEUW geschreven
  // inhoud van zijn siblings in deze toewijzing, niet de oude repo-inhoud.
  for (const file of plannedFiles) {
    const siblingFiles = files.filter((written) => written.path !== file.path);

    // De afschermlijst voor déze beurt: het bestand dat nu geschreven wordt,
    // plus de bestanden uit deze toewijzing die al geschreven zijn. Van die
    // twee ligt de inhoud al in de opdracht, en het gereedschap zou er een
    // oudere versie naast zetten. De nog niet geschreven bestanden uit
    // `plan.paths` horen er juist NIET bij — zie shieldedPathsForTurn in
    // builder-tools.ts voor de missie die op precies dat verschil strandde.
    const shieldedPaths = shieldedPathsForTurn(
      file.path,
      files.map((written) => written.path),
    );

    const written = await writeSingleFile(
      mission,
      assignment,
      plan,
      file,
      usageTracker,
      siblingFiles,
      testContextByPath.get(file.path) ?? null,
      usesVitest,
      objectiveEvidence
        .filter((evidence) => !shieldedPaths.includes(evidence.path))
        .slice(0, MAX_OBJECTIVE_EVIDENCE_FILES),
      buildTools(shieldedPaths),
    );
    files.push({ path: file.path, content: written.content });
    model = written.model;
  }

  if (files.length === 0) {
    throw new Error("De Builder gaf geen bestandsinhoud terug om weg te schrijven.");
  }

  // Bewust pas HIER, na het schrijven van alle bestanden — zie de
  // toelichting bij planMetadata() voor waarom deze volgorde cruciaal is.
  const metadata = await planMetadata(mission, assignment, plan, files, usageTracker);

  return {
    summary: metadata.summary,
    pullRequestTitle: metadata.pullRequestTitle,
    pullRequestBody: metadata.pullRequestBody,
    files,
    model,
  };
}

/**
 * Zorgt dat de vaste werkbranch van deze missie bestaat, en geeft terug of
 * die zojuist is aangemaakt.
 *
 * GEVONDEN ROOT CAUSE (broncodereview, 4 september 2026): hiervóór maakte
 * ELKE builder-toewijzing een nieuwe branch met een tijdstempel, vertrekkend
 * vanaf de standaardbranch — en las ook de "huidige inhoud" van bestanden
 * daarvandaan. Een tweede toewijzing binnen dezelfde missie zag het werk van
 * de eerste dus niet staan, en schreef bij hetzelfde bestand de main-versie
 * terug: stil verlies van werk zodra beide pull requests werden gemerged.
 *
 * Bestaat de branch al, dan wordt hij hergebruikt (nieuwe commits erbovenop).
 * Bestaat hij niet — een nieuwe missie, of een missie waarvan de branch na
 * het mergen is opgeruimd — dan wordt hij aangemaakt vanaf de kop van de
 * standaardbranch, die het eerder gemergede werk dan al bevat.
 *
 * Alleen een 404 telt als "bestaat nog niet"; elke andere GitHub-fout wordt
 * bewust doorgegooid in plaats van geïnterpreteerd als een ontbrekende
 * branch — anders zou een tijdelijke storing stilzwijgend tot een verkeerde
 * basis leiden.
 */
export async function ensureMissionBranch(
  target: GithubRepoTarget,
  missionBranch: string,
  defaultBranch: string,
): Promise<{ created: boolean }> {
  try {
    await getBranchHeadSha(target, missionBranch);
    return { created: false };
  } catch (error) {
    if (!(error instanceof GithubApiError) || error.status !== 404) {
      throw error;
    }
  }

  const baseSha = await getBranchHeadSha(target, defaultBranch);
  await createBranch(target, missionBranch, baseSha);

  return { created: true };
}

/**
 * Zoekt de nog openstaande pull request van deze missiebranch, zodat een
 * tweede toewijzing haar commits aan de bestaande pull request toevoegt in
 * plaats van een tweede pull request voor dezelfde branch te openen (wat
 * GitHub sowieso zou weigeren).
 *
 * Bewust op exacte branchnaam en niet op de missie-prefix: oudere missies
 * hebben nog tijdstempel-branches die met dezelfde prefix beginnen, en die
 * horen niet bij de huidige werkbranch.
 */
export function findOpenMissionPullRequest(
  prs: PullRequestSummary[],
  missionBranch: string,
): PullRequestSummary | null {
  return (
    prs.find((pr) => pr.headRef === missionBranch && !pr.merged && pr.state === "open") ?? null
  );
}

export interface ExecuteBuilderAssignmentInput {
  mission: MissionV2;
  assignment: AssignmentRecord;
}

export interface ExecuteBuilderAssignmentOutput {
  result: RoleResult;
  roleOutput: string;
}

/**
 * Voert een toewijzing van de Builder-rol daadwerkelijk uit: leest de
 * repository via GitHub, laat een LLM de wijzigingen bepalen, en zet die
 * klaar als pull request.
 *
 * Gooit een duidelijke fout wanneer GitHub niet bereikbaar is, de sleutel
 * ontbreekt, of de LLM geen bruikbaar antwoord geeft — de toewijzing blijft
 * dan actief staan (er wordt geen resultaat vastgelegd) zodat de eigenaar
 * het na het oplossen opnieuw kan proberen.
 */
export async function executeBuilderAssignment({
  mission,
  assignment,
}: ExecuteBuilderAssignmentInput): Promise<ExecuteBuilderAssignmentOutput> {
  const startedAt = Date.now();
  const target = getGithubRepoTarget();

  // Eén tracker voor de hele toewijzing: die doet meerdere losse LLM-
  // aanroepen (plannen, per bestand schrijven, samenvatten) en zonder dit
  // zou alleen de kosten van de LAATSTE aanroep zichtbaar worden in plaats
  // van de werkelijke totaalkosten (zie usage-tracker.ts).
  const usageTracker = createUsageTracker();

  // Eén vaste werkbranch per missie, en ALLE leesacties hieronder gebeuren
  // vanaf die branch — niet vanaf de standaardbranch. Zo ziet een tweede
  // toewijzing van dezelfde missie het werk van de eerste staan, inclusief de
  // bestands-sha's die `upsertFile` nodig heeft om erop voort te bouwen in
  // plaats van eroverheen te schrijven. Zie ensureMissionBranch hierboven.
  const defaultBranch = await getDefaultBranch(target);
  const missionBranch = MISSION_BRANCH_NAME(mission.missionId);
  await ensureMissionBranch(target, missionBranch, defaultBranch);

  const tree = await getRepoTree(target, missionBranch);

  const treeText = tree
    .filter((entry) => entry.type === "blob")
    .map((entry) => entry.path)
    .sort()
    .join("\n");

  const plan = await planFiles(mission, assignment, treeText, usageTracker);

  // Niet-testbestanden altijd EERST schrijven binnen een toewijzing, ongeacht
  // in welke volgorde de LLM ze in zijn plan noemde — zie de toelichting bij
  // buildTestContextBlock() hierboven voor waarom: hierdoor bevat de context
  // die een testbestand te zien krijgt altijd de al daadwerkelijk geschreven
  // (nieuwe) inhoud van de bestanden die het waarschijnlijk test.
  plan.paths = [
    ...plan.paths.filter((path) => !isTestFilePath(path)),
    ...plan.paths.filter((path) => isTestFilePath(path)),
  ];

  // Aanwezigheid van een vitest-configbestand in de repository-boom bepaalt
  // of de expliciete "gebruik vitest, geen Jest"-instructie wordt toegevoegd
  // aan testbestanden — dit blijft correct werken als het project ooit van
  // testrunner zou wisselen, zonder dat deze code hoeft te weten welke
  // runner dat precies is.
  const usesVitest = tree.some(
    (entry) => entry.type === "blob" && /^vitest\.config\.(ts|mts|js|mjs)$/.test(entry.path),
  );

  // Bewijslaag (roadmapstap 10). Per testbestand apart, want het bewijs
  // hangt af van wélke module dat testbestand test.
  //
  // Hiervóór werd hier één stijlvoorbeeld voor de hele toewijzing gekozen:
  // het alfabetisch eerste testbestand van de héle repository. Dat had
  // zelden iets met de opdracht te maken, en verder kreeg de Builder geen
  // enkel bestaand bestand te zien wanneer de toewijzing alleen uit een
  // testbestand bestond. Zie context-resolver.ts en resolveTestContext().
  const treePaths = tree.filter((entry) => entry.type === "blob").map((entry) => entry.path);
  const hasWritableSources = plan.paths.some((path) => !isTestFilePath(path));

  // Bestanden die de opdracht zélf noemt (14 september 2026). Zie
  // objective-evidence.ts voor de live missie waaruit dit voortkwam: de
  // opdracht zei "importeer het type uit <pad>", en juist dat bestand kreeg
  // de Builder nooit te zien — waarna het model terecht weigerde te gokken.
  const objectiveEvidence = await gatherObjectiveEvidence(
    target,
    missionBranch,
    [assignment.objective, plan.planSummary].join("\n"),
    treePaths,
    plan.paths.length,
  );

  const testContextByPath = new Map<string, BuilderTestContext>();
  for (const path of plan.paths.filter((candidate) => isTestFilePath(candidate))) {
    testContextByPath.set(
      path,
      await resolveTestContext(
        target,
        missionBranch,
        path,
        plan.paths,
        treePaths,
        hasWritableSources,
      ),
    );
  }

  const plannedFiles: PlannedFile[] = [];
  for (const path of plan.paths) {
    const existing = await getFileContent(target, path, missionBranch);
    plannedFiles.push({
      path,
      currentContent: existing?.content ?? null,
      currentSha: existing?.sha,
    });
  }

  const writeResult = await writeFiles(
    mission,
    assignment,
    plan,
    plannedFiles,
    usageTracker,
    testContextByPath,
    usesVitest,
    objectiveEvidence,
    // Stap 18 (deel 4): de Builder mag zelf opvragen wat hij nodig heeft, in
    // plaats van alleen te krijgen wat wij vooraf konden bedenken.
    (shieldedPaths) => buildBuilderTools(target, missionBranch, treePaths, shieldedPaths),
  );

  // Stap 18 (deel 3): vóór er ook maar iets gecommit wordt, mechanisch
  // nalopen of elke geïmporteerde naam werkelijk bestaat. Zie export-check.ts
  // voor waarom dit er is (een live misser met drie verzonnen imports) en
  // waarom het bij elke twijfel zwijgt in plaats van blokkeert.
  await assertImportedNamesExist(target, missionBranch, treePaths, writeResult.files);

  // Alleen bestanden schrijven die ook echt gepland waren — voorkomt dat de
  // tweede LLM-aanroep alsnog een bestand buiten de lijst van planFiles()
  // verzint en per ongeluk iets onbedoelds overschrijft of een sha-conflict
  // veroorzaakt.
  const plannedPaths = new Set(plan.paths);
  const filesToWrite = writeResult.files
    .filter((file) => plannedPaths.has(file.path))
    .slice(0, MAX_FILES_PER_ASSIGNMENT);

  if (filesToWrite.length === 0) {
    throw new Error(
      "De Builder gaf geen bruikbare bestandsinhoud terug binnen het geplande bestandenoverzicht.",
    );
  }

  // De branch bestaat hier al (zie ensureMissionBranch hierboven) en de
  // sha's komen van diezelfde branch, dus een tweede toewijzing bouwt voort
  // op het werk van de eerste in plaats van het te overschrijven.
  const shaByPath = new Map(plannedFiles.map((file) => [file.path, file.currentSha]));

  for (const file of filesToWrite) {
    await upsertFile(target, {
      path: file.path,
      content: file.content,
      message: `Director: ${assignment.objective}`.slice(0, 200),
      branch: missionBranch,
      sha: shaByPath.get(file.path),
    });
  }

  // Deterministische, door code bepaalde lijst van daadwerkelijk geschreven
  // bestanden — NIET de vrije tekst van de LLM (writeResult.pullRequestBody).
  // De LLM's eigen samenvatting kan meer beweren dan hij daadwerkelijk heeft
  // geschreven (bijvoorbeeld claimen dat een CSS-bestand is aangepast terwijl
  // er alleen een ===FILE===-blok voor het component kwam) — dat gebeurde
  // hier ook echt. Door deze regel altijd zelf toe te voegen aan de
  // pull-requestbeschrijving, hoeft de eigenaar niet te vertrouwen op wat de
  // Builder zégt te hebben gedaan, en is dit ook zichtbaar op GitHub zelf
  // (niet alleen in de app, waar dezelfde lijst al in roleOutput stond).
  const filesLine = `Bestanden in deze pull request (bepaald door de code, niet door de LLM): ${filesToWrite
    .map((file) => file.path)
    .join(", ")}`;

  // Staat er al een open pull request voor deze missiebranch, dan zijn de
  // commits hierboven daar automatisch aan toegevoegd en mag er geen tweede
  // worden geopend (GitHub weigert dat sowieso voor dezelfde head-branch).
  // De beschrijving van die bestaande pull request blijft dan staan zoals hij
  // was; wat deze toewijzing precies heeft geschreven, staat in de roleOutput
  // hieronder en is zichtbaar in de diff van de pull request zelf.
  const openPullRequests = await listPullRequests(target, "open");
  const existingPullRequest = findOpenMissionPullRequest(openPullRequests, missionBranch);

  const pullRequest = existingPullRequest
    ? { url: existingPullRequest.url, number: existingPullRequest.number }
    : await createPullRequest(target, {
        title: writeResult.pullRequestTitle,
        head: missionBranch,
        base: defaultBranch,
        body: [
          writeResult.pullRequestBody,
          "",
          filesLine,
          "",
          `Missie: ${mission.title}`,
          `Toewijzing: ${assignment.objective}`,
          "",
          "Deze pull request is automatisch aangemaakt door de Builder-rol van Mission Engine V2. Beoordeel de wijzigingen en merge alleen wanneer je tevreden bent — er gebeurt niets automatisch.",
        ].join("\n"),
      });

  const durationMs = Date.now() - startedAt;
  const now = new Date().toISOString();

  const roleOutput = [
    writeResult.summary,
    "",
    `Bestanden aangepast: ${filesToWrite.map((file) => file.path).join(", ")}`,
    existingPullRequest
      ? `Toegevoegd aan de bestaande pull request van deze missie: ${pullRequest.url}`
      : `Pull request geopend: ${pullRequest.url}`,
    "Deze wijziging is nog niet gemerged — beoordeel de pull request op GitHub en merge hem zelf wanneer je tevreden bent.",
  ].join("\n");

  const result: RoleResult = {
    resultId: randomUUID(),
    assignmentId: assignment.assignmentId,
    missionId: mission.missionId,
    status: "COMPLETED",
    summary: roleOutput.slice(0, 500),
    deliverables: [pullRequest.url],
    evidence: [],
    assumptions: [],
    uncertainties: [],
    risks: [],
    recommendations: ["Beoordeel de pull request op GitHub voordat je hem merget."],
    successCriteriaResults: {},
    artifactRefs: [pullRequest.url],
    usage: {
      provider: getChatProvider().id,
      model: writeResult.model,
      durationMs,
      inputTokens: usageTracker.totals().inputTokens,
      outputTokens: usageTracker.totals().outputTokens,
      cost: usageTracker.totals().cost,
      currency: "USD",
    },
    createdAt: now,
  };

  return { result, roleOutput };
}
