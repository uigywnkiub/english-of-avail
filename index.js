import fs from 'node:fs'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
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

async function getLineNumber() {
  try {
    const res = await octokit.request(
      'GET /repos/{owner}/{repo}/actions/variables/{variable}',
      {
        owner: OWNER,
        repo: REPOSITORY,
        variable: LINE_NUMBER_VAR_NAME,
        headers: {
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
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

const delay = (ms = 2000) => new Promise((resolve) => setTimeout(resolve, ms))

async function getAIText(prompt) {
  await delay()
  try {
    const content = await AIModel.generateContent(prompt)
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
  return text.trim().replace(/^\[(.*)\]$/s, '$1').trim()
}

function escapeMarkdown(text) {
  return text.replace(/([_*\[\]()~`>#+=|{}.!\-\\])/g, '\\$1')
}

function formatMessage(boldText, hiddenText, progress) {
  const bold = `*${escapeMarkdown(capitalizeFirstLetter(boldText))}*`
  const hidden = `||${escapeMarkdown(capitalizeFirstLetter(hiddenText))}||`
  return `${bold}\n\n${hidden}\n\n${escapeMarkdown(progress)}`
}

function readSrsState(statePath) {
  if (!fs.existsSync(statePath)) return { reviews: {} }

  const encrypted = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  const decipher = createDecipheriv(
    'aes-256-gcm',
    createHash('sha256').update(TG_TOKEN).digest(),
    Buffer.from(encrypted.iv, 'hex'),
  )
  decipher.setAuthTag(Buffer.from(encrypted.authTag, 'hex'))

  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(encrypted.data, 'base64')),
    decipher.final(),
  ])
  return JSON.parse(plaintext.toString('utf8'))
}

function writeSrsState(statePath, state) {
  const iv = randomBytes(12)
  const cipher = createCipheriv(
    'aes-256-gcm',
    createHash('sha256').update(TG_TOKEN).digest(),
    iv,
  )
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(state), 'utf8'),
    cipher.final(),
  ])

  fs.writeFileSync(statePath, `${JSON.stringify({
    version: 1,
    iv: iv.toString('hex'),
    authTag: cipher.getAuthTag().toString('hex'),
    data: ciphertext.toString('base64'),
  })}\n`)
}

async function main(lineNum) {
  const filePath = `${process.cwd()}/dictionary/google-10000-english-usa.txt`
  const words = fs.readFileSync(filePath, 'utf8').trimEnd().split(/\r?\n/)
  const totalWords = words.length
  const statePath = `${process.cwd()}/.srs-state.json`
  const state = readSrsState(statePath)
  state.reviews ??= {}
  writeSrsState(statePath, state)

  const today = new Date().toISOString().slice(0, 10)
  const dueReview = Object.entries(state.reviews)
    .filter(([, review]) => review.dueDate <= today)
    .sort(([indexA, reviewA], [indexB, reviewB]) =>
      reviewA.dueDate.localeCompare(reviewB.dueDate) ||
      Number(indexA) - Number(indexB),
    )[0]

  const isNewWord = !dueReview
  const selectedLineNum = dueReview ? Number(dueReview[0]) : lineNum
  const word = words[selectedLineNum - 1]

  if (!word) {
    log('No new words or reviews are due today.')
    writeWorkflowOutput('new_word', 'false')
    return
  }

  const progress = ((selectedLineNum / totalWords) * 100).toFixed(1)
  log(
    `\x1b[32mProgress ${selectedLineNum}/${totalWords} (${progress}%)${isNewWord ? ' — new' : ' — review'}:\x1b[0m`,
    word,
  )

  const translatedWord = cleanTranslation(
    await getAIText(
      `Translate this English word to Ukrainian. Return only the translation, without quotation marks or brackets: ${word}`,
    ),
  )
  const message = formatMessage(
    word,
    translatedWord,
    `Progress ${selectedLineNum}/${totalWords} (${progress}%)`,
  )
  const buttonData = (grade) => `srs:${selectedLineNum}:${grade}`

  try {
    await bot.api.sendMessage({
      chat_id: TG_CHAT_ID,
      text: message,
      protect_content: true,
      parse_mode: 'MarkdownV2',
      reply_markup: {
        inline_keyboard: [[
          { text: 'Не пам’ятаю', callback_data: buttonData(0) },
          { text: 'Важко', callback_data: buttonData(3) },
          { text: 'Знаю', callback_data: buttonData(5) },
        ]],
      },
    })
  } catch (err) {
    error(err)
    process.exit(1)
  }

  writeWorkflowOutput('new_word', String(isNewWord))
  log('Waiting for your rating in Telegram…')

  await waitForRating({ selectedLineNum, isNewWord, state, statePath })
}

function writeWorkflowOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`)
  }
}

function scheduleReview(previousReview, grade) {
  const repetitions = previousReview?.repetitions ?? 0
  const easeFactor = previousReview?.easeFactor ?? 2.5
  const nextEaseFactor = Math.max(
    1.3,
    easeFactor + (0.1 - (5 - grade) * (0.08 + (5 - grade) * 0.02)),
  )
  const nextRepetitions = grade < 3 ? 0 : repetitions + 1
  const intervalDays = grade < 3
    ? 1
    : nextRepetitions === 1
      ? 1
      : nextRepetitions === 2
        ? 6
        : Math.max(1, Math.round((previousReview?.intervalDays ?? 6) * easeFactor))
  const reviewedAt = new Date()
  const dueAt = new Date(reviewedAt)
  dueAt.setUTCDate(dueAt.getUTCDate() + intervalDays)

  return {
    repetitions: nextRepetitions,
    easeFactor: nextEaseFactor,
    intervalDays,
    dueDate: dueAt.toISOString().slice(0, 10),
    reviewedAt: reviewedAt.toISOString(),
  }
}

function waitForRating({ selectedLineNum, isNewWord, state, statePath }) {
  return new Promise((resolve, reject) => {
    let finished = false
    let processing = false
    const timeout = setTimeout(() => {
      finish(new Error('No Telegram rating received before the workflow timeout.'))
    }, 5 * 60 * 60 * 1000)

    const finish = (err) => {
      if (finished) return
      finished = true
      clearTimeout(timeout)
      bot.stop()
      if (err) reject(err)
      else resolve()
    }

    bot.on('callback_query', async (ctx) => {
      const callback = ctx.callbackQuery
      const match = callback?.data?.match(/^srs:(\d+):(0|3|5)$/)
      if (!match || Number(match[1]) !== selectedLineNum) {
        await ctx.answerCallbackQuery({ text: 'Ця кнопка вже неактуальна.' })
        return
      }
      if (processing || finished) return

      processing = true
      const grade = Number(match[2])
      try {
        state.reviews[String(selectedLineNum)] = scheduleReview(
          state.reviews[String(selectedLineNum)],
          grade,
        )
        writeSrsState(statePath, state)

        const gradeLabel = grade === 5 ? 'Знаю' : grade === 3 ? 'Важко' : 'Не пам’ятаю'
        await ctx.answerCallbackQuery({ text: `Оцінку збережено: ${gradeLabel}` })
        if (callback.message) {
          await ctx.api.editMessageReplyMarkup({
            chat_id: callback.message.chat.id,
            message_id: callback.message.message_id,
            reply_markup: { inline_keyboard: [] },
          }).catch(error)
        }
        finish()
      } catch (err) {
        finish(err)
      }
    })

    bot.startPolling().catch((err) => finish(err))
  })
}

async function runMain() {
  const lineNum = await getLineNumber()
  await main(lineNum)
}

runMain()
