<a name="english"></a>

# ![Aero-Engine Maintenance Agent](.github/assets/readme-banner.png)

<p align="center">
  <a href="#workflow">Workflow</a> &nbsp;·&nbsp; <a href="#local-setup">Local setup</a> &nbsp;|&nbsp; <a href="#简体中文">简体中文 ↓</a>
</p>

When an aircraft engine shows an anomaly, maintenance crews often have to cross-check several manuals, service bulletins, and past records. This agent builds a **knowledge graph** from those sources and links its answers and risk assessments to the **original pages or records**.

## Workflow

| In the app | Action |
| :--- | :--- |
| **Document Library**<br>文档库 | Upload maintenance documents in PDF, DOCX, or XLSX format. |
| **Parse**<br>开始解析 | Extract atomic facts and build the knowledge graph. Add more documents to extend it. |
| **Q&A and Risk Assessment**<br>问答研判 | Ask a question or describe an event. Open a citation to check the source. |

## Local setup

**Requirements** &nbsp; `Python 3.10+` · `Node.js 22.12+`

### Model keys

Enter your DeepSeek key for the language model and your DashScope key for embeddings in the root `.env` file.

```dotenv
DEEPSEEK_API_KEY=your_deepseek_key
DASHSCOPE_API_KEY=your_dashscope_key
```

### Run the app

Open two terminals in the project root. The API creates an empty SQLite database on first run.

**Terminal 1 · API**

```sh
python -m pip install PyMuPDF Pillow
python server/app.py --port 8000
```

**Terminal 2 · Web app**

```sh
cd web
npm ci
npm run dev
```

Open [localhost:5173](http://localhost:5173).

---

## 简体中文

[使用流程](#使用流程) · [本地部署](#本地部署) &nbsp;|&nbsp; [English ↑](#english)

航空发动机维修知识分散在手册、服务通告和历史维修记录中，机务人员分析一次异常往往要翻查多份资料。智能体从这些资料构建**知识图谱**，回答维修问题、研判风险时给出**原文出处**，方便核对判断依据。

### 使用流程

| 操作入口 | 用法 |
| :--- | :--- |
| **文档库** | 上传 PDF、DOCX 或 XLSX 格式的维修资料。 |
| **开始解析** | 提取原子事实并构建知识图谱。后续可继续导入资料，扩充图谱。 |
| **问答研判** | 提问或描述维修事件，点击回答中的引用即可查看原文。 |

### 本地部署

**运行环境** &nbsp; `Python 3.10+` · `Node.js 22.12+`

#### 模型密钥

在项目根目录的 `.env` 中填入自己的 DeepSeek 大模型密钥和 DashScope 向量模型密钥。

```dotenv
DEEPSEEK_API_KEY=your_deepseek_key
DASHSCOPE_API_KEY=your_dashscope_key
```

#### 启动应用

在项目根目录打开两个终端。后端首次启动时会自动创建空的 SQLite 数据库。

**终端 1 · 后端**

```sh
python -m pip install PyMuPDF Pillow
python server/app.py --port 8000
```

**终端 2 · 前端**

```sh
cd web
npm ci
npm run dev
```

打开 [localhost:5173](http://localhost:5173)。
