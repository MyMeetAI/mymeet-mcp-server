import { logger } from './logger.js'
import { AuthError, NotFoundError, RateLimitError, ApiError } from './errors.js'
import type { Format, MeetingScope, Source, SourceInput, Template } from './types.js'

const DEFAULT_BASE_URL = 'https://backend.mymeet.ai'
const REQUEST_TIMEOUT_MS = 15_000
const MAX_RETRIES = 3
const RETRY_DELAYS = [1_000, 2_000, 4_000] // exponential backoff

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

export type Credential =
	| { kind: 'apikey'; apiKey: string }
	| { kind: 'oauth'; email: string }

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

	private async request<T>(
		method: string,
		path: string,
		body?: Record<string, unknown>,
		attempt = 0,
	): Promise<T> {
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

				if (response.status === 401) {
					throw new AuthError()
				}

				if (response.status === 404) {
					const idMatch = path.match(/meeting(?:Id|_id)?[=/]([^/?&]+)/i)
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
					return this.request<T>(method, path, body, attempt + 1)
				}

				if (response.status === 429) {
					throw new RateLimitError()
				}

				throw new ApiError(response.status, text)
			}

			const text = await response.text()
			// Some endpoints legitimately return an empty body (e.g. DELETE) → null.
			// Callers that wrap the result handle this explicitly.
			if (!text) return null as T
			try {
				return JSON.parse(text) as T
			} catch {
				// Some endpoints return plain text, not JSON:
				// /api/meeting/status → "processed", rename/delete → "OK".
				// Return the raw body instead of throwing a JSON parse error.
				return text as T
			}
		} catch (error) {
			if (error instanceof DOMException && error.name === 'AbortError') {
				if (attempt < MAX_RETRIES) {
					const delay = RETRY_DELAYS[attempt] ?? 4_000
					logger.warn(`Timeout on ${method} ${path}, retrying after ${delay}ms`)
					await new Promise(resolve => setTimeout(resolve, delay))
					return this.request<T>(method, path, body, attempt + 1)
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
		return this.request(
			'GET',
			`/api/meeting/status?meeting_id=${encodeURIComponent(meetingId)}`,
		)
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
