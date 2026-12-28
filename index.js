import fs from 'node:fs'
import readline from 'node:readline'
import { log, error } from 'node:console'
import { Octokit } from 'octokit'
import { Bot } from 'node-telegram-bot-api'
import { GoogleGenerativeAI } from '@google/generative-ai'
import 'dotenv/config'

const {
  ENGLISH_OF_AVAIL_REPO_TOKEN,
  OWNER,
  REPOSITORY,
  LINE_NUMBER_VAR_NAME,
  DISABLE_WORKFLOW_VAR_NAME,
  GEMINI_API_KEY,
  GEMINI_MODEL,
  TG_TOKEN,
  TG_CHAT_ID,
} = process.env

const genAI = new GoogleGenerativeAI(GEMINI_API_KEY)
const bot = new Bot(TG_TOKEN)
const octokit = new Octokit({
  auth: ENGLISH_OF_AVAIL_REPO_TOKEN,
})
const AIModel = genAI.getGenerativeModel({
  model: GEMINI_MODEL,
  // Docs https://ai.google.dev/api/generate-content#v1beta.GenerationConfig
  generationConfig: {
    stopSequences: ['\n'],
    // A token is equivalent to about 4 characters for Gemini models. 100 tokens are about 60-80 English words.
    maxOutputTokens: 40,
    // temperature: 0.5,
  },
  // safetySettings,
})

function getErrorStatus(err) {
  return (
    err?.status ??
    err?.statusCode ??
    err?.response?.status ??
    err?.response?.statusCode
  )
}

async function retryOnceOn429(operation) {
  try {
    return await operation()
  } catch (err) {
    if (getErrorStatus(err) !== 429) {
      throw err
    }

    log('Received status 429. Retrying once.')
    await delay()
    return operation()
  }
}

async function getLineNumber() {
  try {
    const res = await retryOnceOn429(() =>
      octokit.request(
        'GET /repos/{owner}/{repo}/actions/variables/{variable}',
        {
          owner: OWNER,
          repo: REPOSITORY,
          variable: LINE_NUMBER_VAR_NAME,
          headers: {
            'X-GitHub-Api-Version': '2022-11-28',
          },
        },
      ),
    )
    const lineNum = parseInt(res.data.value, 10)
    if (lineNum === 0) {
      return 1
    }
    if (!Number.isInteger(lineNum) || lineNum < 1) {
      error(
        'Github variable `line number` must be 1 or more, upper and snake case.',
      )
      process.exit(1)
    }
    return lineNum
  } catch (err) {
    // if (
    //   err.response.data.message === 'Not Found' ||
    //   err.response.data.status === '404'
    // ) {
    //   error('Not found or status 404. Return 1.')
    //   return 1
    // }
    error(err)
    process.exit(1)
  }
}

async function createDisableWorkflowVariable() {
  try {
    await retryOnceOn429(() =>
      octokit.request(
        'PATCH /repos/{owner}/{repo}/actions/variables/{variable}',
        {
          owner: OWNER,
          repo: REPOSITORY,
          variable: DISABLE_WORKFLOW_VAR_NAME,
          value: 'true',
          headers: {
            'X-GitHub-Api-Version': '2022-11-28',
          },
        },
      ),
    )
  } catch (err) {
    error(err)
    process.exit(1)
  }
}

function getLineByNumber(filePath, lineNum, callback) {
  try {
    const file = fs.createReadStream(filePath)
    const rl = readline.createInterface({
      input: file,
      crlfDelay: Infinity,
    })

    let currLine = 0

    rl.on('line', (line) => {
      currLine++
      if (currLine === lineNum) {
        callback(line) // Pass the line to the callback
        rl.close() // Stop reading once the desired line is found
      }
    })

    rl.on('close', async () => {
      if (currLine < lineNum) {
        error(
          `Dictionary file contains ${currLine} lines, but received ${lineNum}.`,
        )

        await createDisableWorkflowVariable()

        process.exit(1)
      }
    })
  } catch (err) {
    error(err)
    process.exit(1)
  }
}

const delay = (ms = 2000) => new Promise((resolve) => setTimeout(resolve, ms))

async function getAIText(prompt) {
  await delay()
  try {
    const content = await retryOnceOn429(() =>
      AIModel.generateContent(prompt),
    )
    return content.response.text().trim()
  } catch (err) {
    error(err)
    process.exit(1)
  }
}

function capitalizeFirstLetter(text) {
  return `${text?.[0].toUpperCase()}${text?.substring(1)}` ?? ''
}

function cleanTranslation(text) {
  return text
    .trim()
    .replace(/^\[(.*)\]$/s, '$1')
    .trim()
}

function escapeMarkdown(text) {
  return text.replace(/([_*\[\]()~`>#+=|{}.!\-\\])/g, '\\$1')
}

const formatPercent = (p) => p.toFixed(2).replace(/\.?0+$/, '')

function formatMessage(word, translation, lineNum, totalWords) {
  const percent = formatPercent((lineNum / totalWords) * 100)
  const en = escapeMarkdown(capitalizeFirstLetter(word))
  const uk = escapeMarkdown(capitalizeFirstLetter(translation))

  const progress = `${lineNum}/${totalWords} · ${percent}%`

  return [`🇺🇸 *${en}*`, `🇺🇦 ||${uk}||`, `\`${progress}\``].join('\n\n')
}

async function main(lineNum) {
  const filePath = `${process.cwd()}/dictionary/google-10000-english-usa.txt`
  const totalWords = fs
    .readFileSync(filePath, 'utf8')
    .trimEnd()
    .split(/\r?\n/).length

  getLineByNumber(filePath, lineNum, async (line) => {
    const progress = formatPercent((lineNum / totalWords) * 100)
    log(
      `\x1b[32mProgress ${lineNum}/${totalWords} (${progress}%):\x1b[0m`,
      line,
    )

    const translatedLine = await getAIText(
      `Translate this English word to Ukrainian. Return only the translation, without quotation marks or brackets: ${line}`,
    )

    const message = formatMessage(
      line,
      cleanTranslation(translatedLine),
      lineNum,
      totalWords,
    )

    try {
      await retryOnceOn429(() =>
        bot.api.sendMessage({
          chat_id: TG_CHAT_ID,
          text: message,
          protect_content: true,
          parse_mode: 'MarkdownV2',
        }),
      )
    } catch (err) {
      error(err)
      process.exit(1)
    }
  })
}

async function runMainTwice() {
  let lineNum = await getLineNumber() // Get initial line number

  await main(lineNum) // Run first time
  // await delay()
  // await main(lineNum + 1) // Run second time with incremented line number
}

runMainTwice()
