# GITLAB AI Code Security Reviewer

由 AI Agent 驱动的 代码安全审查 Gitlab CI。

# 快速开始

在你的仓库中添加 `gitlab-ci.yml`:

```yml
image: node:20.11.0

ai-code-review:
  stage: review
  tags:
    - docker-ci #公司内部docker-ci tag
  script:
    echo "Target reviewer found, triggering AI code review..."
    git clone https://bot:$GITLAB_BOT_TOKEN@gitlab.com/xxx/ai-code-review.git #把仓库fork到gitlab内部
    node ai-code-review.js
  rules:
    - if: "$CI_PIPELINE_SOURCE == 'merge_request_event'"
```

# CI/CD Variables

在需要接入AI的仓库 `Settings > CI/CD` 内添加变量

> 如果是 [claude code](https://claude.md/)：

|Variable|样例|描述|
|---|---|---|
|`ANTHROPIC_BASE_URL`|https://api.xxx.ai/|claude官网或转发api |
|`ANTHROPIC_AUTH_TOKEN`|sk-xxxxxx | 建议定额token+低能耗模型 |
|`GITLAB_BOT_TOKEN`|glpat-xxxxxx|gitlab个人（机器人）主页 > Access tokens > `api 、read_api` 仅2个权限的token |

------

> 如果是 [心流AI助手](https://iflow.cn/)：

|Variable|样例|描述|
|---|---|---|
| `AI_AGENT` | `iflow` | docker内会拉取`@iflow-ai/iflow-cli`包 |
|`IFLOW_API_KEY`|sk-xxxxxx | 心流API平台（有强制效期，请及时更新）<br/> https://platform.iflow.cn/profile?tab=apiKey|
|`GITLAB_BOT_TOKEN`|glpat-xxxxxx|gitlab个人（机器人）主页 > Access tokens > `api 、read_api` 仅2个权限的token|

# 如何工作的？

首先，Gitlab Runner 必须支持 Docker

<img src="./md/gitlab-ci.png" width="300"/>

最简单的示例：

<img src="./md/ci-test.png" width="600"/>

通过预设的 Review Prompt，让AI阅读 changes 并提出建议，

```bash
# claude
cat CODE_REVIEW_1.md | claude -p "query"

# iflow
cat CODE_REVIEW_1.md | iflow
```

为避免CR过于严苛造成困扰，目前对建议进行了分层，并且只有 `CRITICAL 🚨[严重]` 的才会进行评论，

<img src="./md/comment-demo.png" width="600"/>

如果一切顺利，会调用 approval ✅。