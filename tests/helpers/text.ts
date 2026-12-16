/**
 * Text extraction helpers for react-test-renderer assertions.
 *
 * dsh-provider-ui 1.x wraps Button children in a `.dp2-button-content` span, so a button's
 * label is no longer a direct string child. `nodeText` flattens a node's subtree text so
 * button-by-label predicates keep working regardless of internal nesting.
 */
import type { ReactTestInstance } from 'react-test-renderer'

export function nodeText(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === 'string' ? child : child ? nodeText(child) : ''))
    .join('')
}

export function findButtonByText(root: ReactTestInstance, text: string): ReactTestInstance {
  return root.find((node) => node.type === 'button' && nodeText(node).includes(text))
}
