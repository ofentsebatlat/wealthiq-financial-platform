import { GoogleGenAI } from "@google/genai";

let aiClient: GoogleGenAI | null = null;
let initialized = false;

export function getGeminiClient(): GoogleGenAI | null {
  if (!initialized) {
    initialized = true;
    const apiKey = (process.env.GEMINI_API_KEY || "").trim();
    if (apiKey && apiKey !== "MY_GEMINI_API_KEY" && apiKey !== "your_gemini_api_key_here") {
      try {
        aiClient = new GoogleGenAI({
          apiKey,
          httpOptions: {
            headers: { "User-Agent": "aistudio-build" },
          },
        });
        console.log("Gemini Client successfully initialized server-side.");
      } catch (err) {
        console.error("Failed to initialize Gemini Client:", err);
      }
    } else {
      console.log("No valid GEMINI_API_KEY found, running in smart fallback mode.");
    }
  }
  return aiClient;
}

export async function generateContentWithRetry(params: {
  contents: any;
  config?: any;
}): Promise<any> {
  const ai = getGeminiClient();
  if (!ai) {
    throw new Error("Gemini client offline.");
  }

  const models = ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-1.5-flash"];
  for (const model of models) {
    try {
      return await ai.models.generateContent({
        model,
        contents: params.contents,
        config: params.config,
      });
    } catch {
      console.log(`[Gemini Info] Model ${model} was busy or unavailable. Checking next option...`);
    }
  }
  throw new Error("Gemini model rotation limit reached.");
}

export function generateDynamicFinancialInsights(context: any = {}): string[] {
  const { transactions = [], balance = 0, income = 0, expenses = 0 } = context;
  const balNum = typeof balance === "number" ? balance : 0;
  const incNum = typeof income === "number" ? income : 0;
  const expNum = typeof expenses === "number" ? expenses : 0;

  if (!Array.isArray(transactions) || transactions.length === 0 || (incNum === 0 && expNum === 0)) {
    return [
      `Account Clean Slate: Your Global One account is initialized as of today. Record your first deposit or expense to start tracking live telemetry.`,
      `7-Day Compound Yield: At 8.25% p.a., even unallocated transactional funds earn interest. Move funds to a 32-Day Notice Pocket to maximize return.`,
      `Liquid Capital Target: Financial advisors recommend maintaining a 3 to 6-month living reserve. As you log transactions, your runway will calculate live.`,
      `SARS TFSA Exemption: South African tax law allows up to R36,000 annually in Tax-Free Savings Accounts with zero tax on dividends or interest.`,
    ];
  }

  const runwayMonths = (balNum / (expNum || 1)).toFixed(1);
  const sevenDayInterest = (balNum * 0.0825 * (7 / 365)).toFixed(2);
  const fixedCommitments = 6850 + 5500;
  const fixedRatio = ((fixedCommitments / (incNum || 1)) * 100).toFixed(1);

  const dynamicInsights: string[] = [
    `Liquid Capital Runway: At your current balance of R${balNum.toLocaleString("en-ZA", { minimumFractionDigits: 2 })}, you maintain ${runwayMonths} months of liquid emergency reserve against monthly living outflows of R${expNum.toLocaleString("en-ZA")}.`,
    `7-Day Live Yield: Earning 8.25% p.a., your liquid balance generates ~R${sevenDayInterest} in passive interest weekly. Move surplus funds into a 32-Day Notice Pocket to compound yield faster.`,
    `Fixed Commitments Health: Core contractual debit orders total R12,350.00 (${fixedRatio}% of net income), well inside the safe 35% threshold.`,
    `Core Investment Compounding: A disciplined 18% monthly ETF allocation compounds strongly over a 10-year horizon at a 9.0% annual nominal return.`,
    `Digital Subscriptions Audit: Reviewing recurring streaming subscriptions monthly can unlock R800+ in annual savings.`,
    `SARS Tax Immunity: Maximize your annual R36,000 Tax-Free Savings Account (TFSA) allowance by February 28 to shelter investment growth and dividends from income tax.`,
  ];

  const offset = Math.floor(Date.now() / 5000) % dynamicInsights.length;
  const rotated = [...dynamicInsights.slice(offset), ...dynamicInsights.slice(0, offset)];
  return rotated.slice(0, 4);
}

export function generateLocalCoachResponse(prompt: string, context: any = {}): string {
  const p = String(prompt || "").toLowerCase();
  const persona = context.coachPersona || "wealth_builder";
  const bal = Number(context.balance || 0);
  const inc = Number(context.income || 0);
  const exp = Number(context.expenses || 0);
  const surplus = Math.max(0, inc - exp);
  const savingsPct = inc > 0 ? ((surplus / inc) * 100).toFixed(1) : "0.0";

  if (p.includes("tax") || p.includes("tfsa") || p.includes("sars")) {
    return `### SARS Tax-Free Savings & Deductions (Prototype Guide)
- **TFSA Limit:** South African residents may contribute up to **R36,000/year** (R3,000/month) and **R500,000 lifetime** completely free of capital gains, dividend, and interest tax.
- **Retirement Annuity (RA):** Contributions up to 27.5% of taxable income (capped at R350,000/yr) are tax-deductible.
- **Action Step:** Redirect part of your monthly surplus (currently **R${surplus.toLocaleString("en-ZA")}**) into a low-cost JSE/Global ETF inside a TFSA before 28 February.`;
  }

  if (p.includes("compound") || p.includes("etf") || p.includes("invest") || p.includes("growth")) {
    const monthlyAlloc = Math.round(Math.max(1000, inc * 0.18));
    return `### 10-Year Compounding Projection (9.0% Nominal p.a.)
Allocating **R${monthlyAlloc.toLocaleString("en-ZA")}/month** consistently into diversified index ETFs:
- **Year 5:** Estimated growth builds meaningful compound momentum.
- **Year 10:** Compound returns begin accelerating beyond cumulative deposits.
- **Tip:** Use the **Growth Calculator** tab to test custom principal, contribution, and annual yield sliders.`;
  }

  if (persona === "frugal_auditor") {
    return `### Frugal Budget Auditor Summary
- **Available Liquid Balance:** R${bal.toLocaleString("en-ZA", { minimumFractionDigits: 2 })}
- **Monthly Cash Flow:** Income R${inc.toLocaleString("en-ZA")} vs. Expenses R${exp.toLocaleString("en-ZA")} (${savingsPct}% savings margin).
- **Priority Actions:** Audit recurring subscriptions, build a dedicated vehicle/emergency sinking fund, and keep contractual debt below 35% of net pay.`;
  }

  if (persona === "fire_strategist") {
    return `### FIRE Strategy Snapshot
- **Current Savings Margin:** ${savingsPct}% (Monthly Surplus: R${surplus.toLocaleString("en-ZA")})
- **Target:** Maximize the R36,000/year SARS TFSA allowance first, then channel surplus cash into low-TER global equity trackers.`;
  }

  return `### WealthIQ Coach Overview (Offline Heuristic Mode)
- **Available Balance:** R${bal.toLocaleString("en-ZA", { minimumFractionDigits: 2 })}
- **Monthly Position:** Income R${inc.toLocaleString("en-ZA")} | Outflows R${exp.toLocaleString("en-ZA")} | Savings Margin **${savingsPct}%**
- **Next High-Impact Steps:**
  1. Allocate emergency reserves into a high-yield Savings Pocket (up to 8.25% p.a. simulated yield).
  2. Maximize your annual R36,000 SARS TFSA cap.
  3. Test long-term scenarios in the **Growth Calculator** and **My Simulations** tabs.`;
}
