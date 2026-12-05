import { act, renderHook } from '@testing-library/react'
import { createElement } from 'react'
import { SWRConfig, useSWRConfig } from 'swr'
import useSWRInfinite, { unstable_serialize } from 'swr/infinite'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

function setup(fetcher: (key: string) => Promise<string>) {
  const cache = new Map()
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    createElement(SWRConfig, { value: { provider: () => cache } }, children)
  const getKey = (index: number) => `pages/${index}`
  const { result } = renderHook(
    () => {
      const { data, mutate } = useSWRInfinite(getKey, fetcher, {
        revalidateOnMount: false,
        revalidateFirstPage: false
      })
      return { data, mutate, cache: useSWRConfig().cache }
    },
    { wrapper }
  )
  return { result, cache, getKey }
}

it('ordinary revalidation writes its value to both caches (control)', async () => {
  const pending = deferred<string>()
  const fetcher = jest.fn(() => pending.promise)
  const { result, cache, getKey } = setup(fetcher)
  let request!: Promise<unknown>
  act(() => {
    request = result.current.mutate()
  })
  expect(fetcher).toHaveBeenCalledTimes(1)
  await act(async () => {
    pending.resolve('fresh')
    await request
  })
  expect(cache.get(unstable_serialize(getKey))?.data).toEqual(['fresh'])
  expect(cache.get(getKey(0))?.data).toBe('fresh')
})

it('a superseded revalidation does not write its page into the cache', async () => {
  const older = deferred<string>()
  const newer = deferred<string>()
  const fetcher = jest
    .fn()
    .mockImplementationOnce(() => older.promise)
    .mockImplementationOnce(() => newer.promise)
  const { result, cache, getKey } = setup(fetcher)
  let pending!: Promise<unknown[]>
  act(() => {
    pending = Promise.all([result.current.mutate(), result.current.mutate()])
  })
  expect(fetcher).toHaveBeenCalledTimes(2)

  await act(async () => newer.resolve('fresh'))
  expect(result.current.data).toEqual(['fresh'])
  await act(async () => {
    older.resolve('stale')
    await pending
  })

  expect(cache.get(unstable_serialize(getKey))?.data).toEqual(['fresh'])
  expect(cache.get(getKey(0))?.data).toBe('fresh')
})
