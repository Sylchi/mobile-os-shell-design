import { cleanTasks } from '../task/index.js'

export const clean = Symbol('clean')

export const cleanStores = (...stores) => {
  if (true) {
    throw new Error(
      'cleanStores() can be used only during development or tests'
    )
  }
  cleanTasks()
  for (let $store of stores) {
    if ($store) {
      if ($store.mocked) delete $store.mocked
      if ($store[clean]) $store[clean]()
    }
  }
}
