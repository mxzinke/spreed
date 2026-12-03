/*!
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import axios from '@nextcloud/axios'
import { flushPromises, mount } from '@vue/test-utils'
import { AxiosError } from 'axios'
import { createPinia } from 'pinia'
import { expect, test, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createStore } from 'vuex'
import { mockedChatMessages } from '../../__mocks__/messages.ts'
import { EventBus } from '../../services/EventBus.ts'
import storeConfig from '../../store/storeConfig.js'
import { useChatStore } from '../../stores/chat.ts'
import { generateOCSErrorResponse, generateOCSResponse } from '../../test-helpers.js'
import { useGetMessagesProvider } from '../useGetMessages.ts'

// A 304 establishes the cursor. A transient failure should also allow recovery.
test.each([304, 503, 'ERR_NETWORK'])('recovers a missed relay message after %s on the first poll', async (firstResult) => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
	const token = 'example'
	const message = (id) => ({ ...mockedChatMessages.appearance1, token, id, threadId: id })
	const history = Array.from({ length: 41 }, (_, i) => message(i + 1))
	const store = createStore(storeConfig)
	const pinia = createPinia()
	const emptyView = { render: () => null }
	const router = createRouter({
		history: createMemoryHistory(),
		routes: [
			{ path: '/', name: 'home', component: emptyView },
			{ path: '/call/:token', name: 'conversation', component: emptyView },
		],
	})
	await router.push('/call/' + token)
	store.commit('addConversation', { token, attendeeId: 1, lastReadMessage: 41, lastMessage: message(41) })
	store.commit('addParticipant', { token, participant: { attendeeId: 1 } })

	const forwardReads = []
	const get = vi.spyOn(axios, 'get').mockImplementation(async (url, { params }) => {
		if (url.endsWith('/41/context')) {
			return generateOCSResponse({ payload: history })
		}
		forwardReads.push(params)
		if (forwardReads.length === 1) {
			if (firstResult === 'ERR_NETWORK') {
				throw new AxiosError('Network Error', 'ERR_NETWORK')
			}
			throw generateOCSErrorResponse({ status: firstResult })
		}
		const newer = [message(42), message(43)].filter((m) => m.id > params.lastKnownMessageId)
		if (!newer.length) {
			throw generateOCSErrorResponse({ status: 304 })
		}
		return generateOCSResponse({ payload: newer })
	})
	const wrapper = mount({
		setup() {
			useGetMessagesProvider()
			return () => null
		},
	}, { global: { plugins: [store, pinia, router] } })

	try {
		await flushPromises()
		const chat = useChatStore(pinia)
		expect(chat.getLastKnownId(token)).toBe(41)
		expect(chat.getLastServerResponseId(token)).toBeUndefined()
		EventBus.emit('signaling-supported-features', ['chat-relay'])
		await flushPromises()
		expect(forwardReads).toEqual([expect.objectContaining({ lookIntoFuture: 1, timeout: 0, lastKnownMessageId: 41 })])
		expect(get).toHaveBeenCalledTimes(2) // context + first forward read
		const initialGetCount = get.mock.calls.length
		const checkpointAfterFirstRead = chat.getLastServerResponseId(token) ?? null

		// Message 42 is available on the server but its relay event was missed.
		// Deliver 43 normally. The HTTP retry still needs to start from 41.
		EventBus.emit('signaling-message-received', { token, message: message(43) })
		expect(chat.getLastKnownId(token)).toBe(43)
		expect(chat.getMessagesList(token).some((m) => m.id === 43)).toBe(true)
		const snapshots = []
		for (const elapsedMinutes of [2, 4]) {
			await vi.advanceTimersByTimeAsync(120_000)
			snapshots.push({
				elapsedMinutes,
				followUpRequests: get.mock.calls.length - initialGetCount,
				recovered42: chat.getMessagesList(token).some((m) => m.id === 42),
			})
		}
		for (const snapshot of snapshots) {
			expect(snapshot.recovered42, JSON.stringify({ checkpointAfterFirstRead, snapshots })).toBe(true)
		}
	} finally {
		await router.push('/')
		wrapper.unmount()
		get.mockRestore()
		vi.clearAllTimers()
		vi.useRealTimers()
	}
})
