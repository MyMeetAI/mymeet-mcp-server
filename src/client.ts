import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { logger } from './logger.js'
import {
	AccessDeniedError,
	AccountMismatchError,
	AuthError,
	NotFoundError,
	RateLimitError,
	ApiError,
	MediaImportError,
} from './errors.js'
import type { Format, ImportMediaInput, MeetingScope, Source, SourceInput, Template } from './types.js'

const DEFAULT_BASE_URL = 'https://backend.mymeet.ai'
const REQUEST_TIMEOUT_MS = 15_000
const MAX_RETRIES = 3
const RETRY_DELAYS = [1_000, 2_000, 4_000] // exponential backoff

const MeetingStatusBatchSchema = z.object({ statuses: z.record(z.unknown()) })
const ImportAcceptedSchema = z.object({
	meeting_id: z.string().min(1),
	source: z.enum(['youtube', 'yandex_disk', 'google_drive']),
	status: z.string().min(1),
})
const ImportRejectionSchema = z.object({
	code: z.string().min(1).optional(),
	message: z.string().min(1),
})
const BackendMessageSchema = z.object({ message: z.string().min(1) })

function parseBody(text: string): unknown {
	if (!text) return null
	try {
		return JSON.parse(text)
	} catch {
		return text
	}
}

const MEETING_HOST_PATTERNS: { source: Source; hosts: string[]; pathPrefix?: string }[] = [
	{ source: 'gmeet', hosts: ['meet.google.com'] },
	{ source: 'zoom', hosts: ['zoom.us', 'zoom.com'] },
	{ source: 'yandextelemost', hosts: ['telemost.yandex', 'telemost.360.yandex'] },
	{ source: 'msteams', hosts: ['teams.microsoft.com', 'teams.live.com', 'teams.microsoft.us'] },
	{ source: 'mtslink', hosts: ['mts-link.ru'] },
	{ source: 'konturtalk', hosts: ['.ktalk.', 'talk.magnit', 'talk.a101', 'konturtalk.'] },
	{ source: 'sberjazz', hosts: ['salutejazz', 'jazz.sber', 'salute.online'] },
	{ source: 'lark', hosts: ['larksuite.com', 'larkoffice.com', 'feishu.cn'] },
	{ source: 'bitrix24', hosts: ['bitrix24'], pathPrefix: '/video/' },
	{ source: 'trueconf', hosts: ['trueconf'] },
	{ source: 'jitsi', hosts: ['meet.jit.si', 'jitsi'] },
]

export type OAuthCredential = {
	kind: 'oauth'
	email: string
	subject: string
	resourceMetadata: string
}

export type Credential = { kind: 'apikey'; apiKey: string } | OAuthCredential

export class MyMeetApiClient {
	private credential: Credential
	private serviceSecret: string
	private baseUrl: string

	constructor(credential: Credential | string, baseUrl = DEFAULT_BASE_URL) {
		this.credential =
			typeof credential === 'string'
				? { kind: 'apikey', apiKey: credential }
				: credential
		this.serviceSecret = process.env.MYMEET_SERVICE_SECRET ?? ''
		if (this.credential.kind === 'oauth' && !this.serviceSecret) {
			throw new Error('MYMEET_SERVICE_SECRET is required for OAuth credentials')
		}
		this.baseUrl = baseUrl.replace(/\/$/, '')
	}

	private async request(
		method: string,
		path: string,
		body?: Record<string, unknown>,
		idempotencyKey?: string,
		attempt = 0,
	): Promise<unknown> {
		const url = new URL(path, this.baseUrl)

		const controller = new AbortController()
		const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

		const headers: Record<string, string> =
			this.credential.kind === 'apikey'
				? { 'X-API-KEY': this.credential.apiKey }
				: {
						'X-Service-Secret': this.serviceSecret,
						'X-User-Email': this.credential.email,
					}
		if (body) headers['Content-Type'] = 'application/json'
		if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey

		try {
			logger.debug(`${method} ${path}`, { attempt })

			const response = await fetch(url.toString(), {
				method,
				headers,
				body: body ? JSON.stringify(body) : undefined,
				signal: controller.signal,
			})

			if (!response.ok) {
				const text = await response.text().catch(() => '')

				if (response.status === 401 && this.credential.kind === 'oauth') {
					logger.warn('MyMeet rejected the identity of an OAuth token')
					throw new AccountMismatchError(this.credential.email, this.credential.resourceMetadata)
				}

				if (idempotencyKey) {
					const rejection = ImportRejectionSchema.safeParse(parseBody(text))
					if (rejection.success && (rejection.data.code || response.status === 403)) {
						throw new MediaImportError(
							rejection.data.code ?? 'forbidden',
							rejection.data.message,
							response.status,
							idempotencyKey,
						)
					}
					if (response.status === 429) {
						throw new MediaImportError('rate_limit_exceeded', 'Too many import requests.', 429, idempotencyKey)
					}
				}

				if (response.status === 401) {
					throw new AuthError()
				}

				if (response.status === 403) {
					const refusal = BackendMessageSchema.safeParse(parseBody(text))
					throw new AccessDeniedError(
						refusal.success ? refusal.data.message.slice(0, 200) : text.slice(0, 200) || 'Access denied',
					)
				}

				if (response.status === 404) {
					const idMatch = path.match(/meeting(?:Id|_ids?)?[=/]([^/?&]+)/i)
					throw new NotFoundError(idMatch?.[1] ?? 'unknown')
				}

				if (
					(response.status === 429 || response.status >= 500) &&
					attempt < MAX_RETRIES
				) {
					const delay = RETRY_DELAYS[attempt] ?? 4_000
					logger.warn(`Retrying ${method} ${path} after ${delay}ms`, {
						status: response.status,
						attempt: attempt + 1,
					})
					await new Promise(resolve => setTimeout(resolve, delay))
					return this.request(method, path, body, idempotencyKey, attempt + 1)
				}

				if (response.status === 429) {
					throw new RateLimitError()
				}

				throw new ApiError(response.status, text)
			}

			return parseBody(await response.text())
		} catch (error) {
			if (error instanceof DOMException && error.name === 'AbortError') {
				if (attempt < MAX_RETRIES) {
					const delay = RETRY_DELAYS[attempt] ?? 4_000
					logger.warn(`Timeout on ${method} ${path}, retrying after ${delay}ms`)
					await new Promise(resolve => setTimeout(resolve, delay))
					return this.request(method, path, body, idempotencyKey, attempt + 1)
				}
				throw new ApiError(0, `Request timeout after ${REQUEST_TIMEOUT_MS}ms`)
			}
			throw error
		} finally {
			clearTimeout(timeout)
		}
	}

	async listMeetings(
		page = 1,
		perPage = 20,
		scope: MeetingScope = 'mine',
	): Promise<unknown> {
		const backendPage = Math.max(0, page - 1)
		const path =
			scope === 'workspace'
				? '/api/workspaces/active/all-meetings'
				: '/api/workspaces/active/user-meetings'
		const params = new URLSearchParams({
			page: String(backendPage),
			perPage: String(perPage),
		})

		return this.request('GET', `${path}?${params.toString()}`)
	}

	async getMeetingStatus(meetingId: string): Promise<unknown> {
		const response = await this.request(
			'GET',
			`/api/meeting/status?meeting_ids=${encodeURIComponent(meetingId)}`,
		)
		const batch = MeetingStatusBatchSchema.safeParse(response)
		if (!batch.success) return response
		const { statuses } = batch.data
		if (!Object.hasOwn(statuses, meetingId)) {
			throw new ApiError(502, 'Incomplete meeting status response.')
		}
		return statuses[meetingId]
	}

	async getMeetingReport(meetingId: string): Promise<unknown> {
		return this.request(
			'GET',
			`/api/video/report?meeting_id=${encodeURIComponent(meetingId)}`,
		)
	}

	async downloadMeeting(meetingId: string, format: Format): Promise<unknown> {
		return this.request(
			'GET',
			`/api/storage/download?meeting_id=${encodeURIComponent(meetingId)}&format=${format}`,
		)
	}

	async recordMeeting(params: {
		link: string
		title: string
		dateTime: string
		template: Template
		source?: SourceInput
		password?: string
		cron?: string
		participants?: string[]
	}): Promise<unknown> {
		let source = params.source ?? this.detectSource(params.link)
		if (source === 'telemost') source = 'yandextelemost'
		if (source === 'teams') source = 'msteams'

		return this.request('POST', '/api/record-meeting', {
			link: params.link,
			title: params.title,
			local_date_time: params.dateTime,
			template_name: params.template,
			source,
			meeting_password: params.password,
			cron: params.cron,
			participants: params.participants,
		})
	}

	async importMedia({ url, templateName, speakersNumber, requestId = randomUUID() }: ImportMediaInput) {
		let response: unknown
		try {
			response = await this.request(
				'POST',
				'/api/video/import-link',
				{ url, template_name: templateName, speakers_number: speakersNumber },
				requestId,
			)
		} catch (error) {
			const transportFailed = error instanceof TypeError
			const responseUnconfirmed =
				error instanceof ApiError && (error.statusCode === 0 || (error.statusCode ?? 0) >= 500)
			if (transportFailed || responseUnconfirmed) {
				throw new MediaImportError('import_request_uncertain', 'The import request could not be confirmed.', 0, requestId)
			}
			// Preserve the backend code and request ID on typed import rejections.
			throw error
		}
		const accepted = ImportAcceptedSchema.safeParse(response)
		if (!accepted.success) {
			throw new MediaImportError('import_request_uncertain', 'The import response could not be read.', 0, requestId)
		}
		const { meeting_id, source, status } = accepted.data
		return { meetingId: meeting_id, source, status, requestId }
	}

	async renameMeeting(meetingId: string, name: string): Promise<unknown> {
		return this.request('PUT', '/api/meeting', {
			meetingId,
			newName: name,
		})
	}

	async regenerateTemplate(
		meetingId: string,
		template: Template,
	): Promise<unknown> {
		return this.request('POST', '/api/generate-new-template', {
			meeting_id: meetingId,
			template_name: template,
		})
	}

	async updateSummary(
		meetingId: string,
		params: { templateId: string; entityName: string; newSummaryText: string },
	): Promise<unknown> {
		return this.request('PUT', `/api/meeting/${encodeURIComponent(meetingId)}/summary`, {
			templateId: params.templateId,
			entityName: params.entityName,
			newSummaryText: params.newSummaryText,
		})
	}

	async deleteMeeting(meetingId: string): Promise<unknown> {
		// Deletion is handled by the DELETE branch of /api/video/report —
		// there is no separate /api/delete-meeting endpoint.
		return this.request('DELETE', `/api/video/report?meeting_id=${encodeURIComponent(meetingId)}`)
	}

	private detectSource(link: string): Source | undefined {
		const { hostname, pathname } = new URL(link)
		const dottedHostname = `.${hostname}.`
		return MEETING_HOST_PATTERNS.find(({ hosts, pathPrefix }) =>
			hosts.some(pattern => dottedHostname.includes(pattern)) &&
			(!pathPrefix || pathname.toLowerCase().startsWith(pathPrefix)),
		)?.source
	}
}
