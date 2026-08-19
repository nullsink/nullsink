/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { render, screen } from "@testing-library/react";
import { Layout } from "./Layout.tsx";

test("the public source link names the concept and points to the GitLab repository", () => {
  render(
    <Layout>
      <p>content</p>
    </Layout>,
  );

  expect(screen.getByRole("link", { name: "source" })).toHaveAttribute(
    "href",
    "https://gitlab.com/c99e/nullsink",
  );
  expect(screen.queryByRole("link", { name: /github/i })).not.toBeInTheDocument();
});
