const { execSync } = require("child_process");
const fs = require("fs");
const https = require("https");

class GitLabMRReviewer {
  constructor() {
    this.config = {
      gitlabApiUrl: process.env.CI_API_V4_URL,
      projectId: process.env.CI_PROJECT_ID,
      mrIid: process.env.CI_MERGE_REQUEST_IID,
      token: process.env.GITLAB_BOT_TOKEN,
      aiAgent: process.env.AI_AGENT || "claude",
    };

    this.validateConfig();
    this.diff_refs = {};
  }

  validateConfig() {
    const required = ["gitlabApiUrl", "projectId", "mrIid", "token"];
    for (const key of required) {
      if (!this.config[key]) {
        throw new Error(`Missing required environment variable: ${key}`);
      }
    }
  }

  async getMRChanges() {
    console.log("Getting MR changes...");
    try {
      // get diff content from gitlab api

      const response = await safeFetch(
        `${this.config.gitlabApiUrl}/projects/${this.config.projectId}/merge_requests/${this.config.mrIid}/changes`,
        { headers: { "PRIVATE-TOKEN": this.config.token } }
      );
      const res = await response.json();
      const changes = res.changes || [];
      if (changes.length > 0) {
        const mrChanges = changes;
        this.diff_refs = res.diff_refs;
        return mrChanges;
      }
      return [];
    } catch (error) {
      console.error("Error reading diff files:", error);
      return [];
    }
  }

  async callAiCLI(prompt) {
    console.log("Calling AI CLI for code review...");

    if (!/^\d+$/.test(this.config.mrIid)) {
      throw new Error("Invalid MR ID");
    }

    // Use AI CLI command line tool and generate markdown file directly
    const reviewFileName = `CODE_REVIEW_${this.config.mrIid}.md`;

    // Write prompt directly to the markdown file as a starting point
    fs.writeFileSync(reviewFileName, prompt, "utf8");

    // Call AI CLI with the markdown file
    const command = `cat ${reviewFileName} | ${this.config.aiAgent}`;
    const result = execSync(command, { encoding: "utf8" });

    console.log("AI CLI command:", command, result);

    return result;
  }

  generateReviewPrompt(mrChanges) {
    return `**OBJECTIVE:**  
As a senior front-end engineer, analyze the modified DIFF of a GitLab Merge Request. Focus **only on new low-level bugs** that could cause runtime errors, crashes, or incorrect behavior. Skip style, naming, formatting, or performance issues. Target ~20% comment rate to avoid overloading reviewers.

**BUG TYPES TO DETECT:**

* Null/undefined dereference
* Out-of-bounds array/string access
* Off-by-one or missing boundary checks
* Concurrency/race conditions
* Resource leaks (file handles, DB connections)
* Ignored return values or swallowed exceptions
* Unsafe casts or type conversions
* Faulty serialization/deserialization
* Non-idempotent retry logic
* Incorrect API/library usage
* Reversed or wrong conditionals (\`||\` vs \`&&\`, misplaced negation)

**CONTEXT RULES (important):**

* Always consider **input validation and surrounding checks**.
* If the code constrains values (e.g., regex validation, type guards), assume the constraint is effective unless contradicted.
* Distinguish between **theoretical risks** (possible if validation is absent) and **practical risks** (still possible under given validation). Only report the latter.
* Use **dataflow/contextual reasoning**: analyze how variables are derived before concluding they are unsafe.
* Ignore legacy issues outside the DIFF, unless the change directly introduces or worsens them.

**OUTPUT (JSON ONLY):**

\`\`\`json
[
  {
    "new_path": "/src/index.js",
    "new_line": 42,
    "comment": "简洁的审查建议 (Concise review note in Chinese)",
    "severity": "MAJOR",
    "confidence": 0.95
  }
]
\`\`\`

**Rules:**

* Only report **new/modified bugs**, ignore untouched legacy code.
* Severity: \`CRITICAL\` = crash/data corruption, \`MAJOR\` = likely runtime bug, \`MINOR\` = edge-case misbehavior.
* Confidence ≥0.8; do not report lower.
* If no issues, output \`[]\`.
* Output **JSON only**, no extra commentary.

**DIFF:**

\`\`\`json
${JSON.stringify(mrChanges, null, 2)}
\`\`\`
`;
  }

  async postReviewComment(reviewResult) {
    try {
      // Since reviewResult is now directly markdown content, use it as is
      const findings = extractJsonArrays(reviewResult);
      const { base_sha, head_sha, start_sha } = this.diff_refs || {};
      const emoji = {
        CRITICAL: "🚨[严重]",
        MAJOR: "🚧[注意]",
        MINOR: "💡[建议]",
      };

      const findingsFilter = findings.filter((f) => f.severity === "CRITICAL");
      if (findingsFilter.length === 0) {
        return [];
      }

      const results = await Promise.all(
        findingsFilter.map(async (f) => {
          const body = `${emoji[f.severity]} ${f.comment}`;
          const payload = {
            body,
            position: {
              position_type: "text",
              base_sha,
              head_sha,
              start_sha,
              new_path: f.new_path,
              new_line: f.new_line,
            },
          };
          const response = await safeFetch(
            `${this.config.gitlabApiUrl}/projects/${this.config.projectId}/merge_requests/${this.config.mrIid}/discussions`,
            {
              method: "POST",
              headers: {
                "PRIVATE-TOKEN": this.config.token,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(payload),
            }
          );
          return await response.json();
        })
      );
      return results;
    } catch (error) {
      console.error(
        "Error posting review comment:",
        error.response?.data || error.message
      );
      throw error;
    }
  }

  async postApproval() {
    try {
      const approvalResponse = await safeFetch(
        `${this.config.gitlabApiUrl}/projects/${this.config.projectId}/merge_requests/${this.config.mrIid}/approvals`,
        { headers: { "PRIVATE-TOKEN": this.config.token } }
      );
      const { user_can_approve } = await approvalResponse.json();
      if (user_can_approve) {
        const response = await safeFetch(
          `${this.config.gitlabApiUrl}/projects/${this.config.projectId}/merge_requests/${this.config.mrIid}/approve`,
          {
            method: "POST",
            headers: {
              "PRIVATE-TOKEN": this.config.token,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ sha: this.diff_refs.head_sha }),
          }
        );
        return await response.json();
      }
    } catch (error) {
      console.error("Error approving MR:", error);
      throw error;
    }
  }

  cleanupFiles() {
    const filesToCleanup = [`CODE_REVIEW_${this.config.mrIid}.md`];

    console.log("Cleaning up temporary files...");
    filesToCleanup.forEach((file) => {
      try {
        if (fs.existsSync(file)) {
          fs.unlinkSync(file);
          console.log(`Deleted: ${file}`);
        }
      } catch (error) {
        console.warn(`Failed to delete ${file}:`, error.message);
      }
    });
    console.log("File cleanup completed");
  }

  async run() {
    try {
      console.log("Starting AI MR Review...");
      console.log("Configuration:", this.config);

      // 1. Get MR changes
      const mrChanges = await this.getMRChanges();

      if (!mrChanges || mrChanges.length === 0) {
        console.log("No changes found, skipping review");
        return;
      }

      // 2. Generate review prompt
      const prompt = this.generateReviewPrompt(mrChanges);

      // 3. Get AI review
      const reviewResult = await this.callAiCLI(prompt);

      // 4. Post comment to MR
      const comments = await this.postReviewComment(reviewResult);

      // 5. approve MR
      if (comments.length === 0) {
        await this.postApproval();
      }

      console.log("AI MR Review completed successfully");
    } catch (error) {
      console.error("AI MR Review failed:", error);
      process.exit(1);
    } finally {
      // Always cleanup files, regardless of success or failure
      this.cleanupFiles();
    }
  }
}

// npm install -g @iflow-ai/iflow-cli
// npm install -g @anthropic-ai/claude-code
// Run the reviewer
if (require.main === module) {
  const npmInstall =
    process.env.AI_AGENT === "iflow"
      ? "@iflow-ai/iflow-cli"
      : "@anthropic-ai/claude-code";
  execSync(`npm install -g ${npmInstall}`, { stdio: "inherit" });
  const reviewer = new GitLabMRReviewer();
  reviewer.run();
}

module.exports = GitLabMRReviewer;

const extractJsonArrays = (str) => {
  let r = [],
    i = 0;
  while (i < str.length) {
    let s = str.indexOf("[", i);
    if (s === -1) break;
    let c = 0,
      e = s;
    while (e < str.length) {
      if (str[e] === "[") c++;
      else if (str[e] === "]") c--;
      e++;
      if (c === 0) break;
    }
    try {
      let p = JSON.parse(str.slice(s, e));
      Array.isArray(p) && r.push(...p);
    } catch {}
    i = e;
  }
  return r;
};

const agent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 3000,
  maxSockets: 10,
  timeout: 30000,
});

async function safeFetch(url, options = {}, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, {
        agent,
        ...options,
      });

      if (!res.ok) {
        const body = await res.text();
        throw new Error(`HTTP ${res.status}: ${body}`);
      }

      return res;
    } catch (e) {
      // 捕获常见 socket 错误
      const isSocketErr =
        e?.cause?.code === "UND_ERR_SOCKET" ||
        /socket|other side closed/i.test(e?.message || "");
      if (isSocketErr && i < retries - 1) {
        console.warn(`⚠️ Socket closed, retrying (${i + 1}/${retries})...`);
        await new Promise((r) => setTimeout(r, 1000 * (i + 1))); // 递增重试间隔
        continue;
      }
      throw e;
    }
  }
}
