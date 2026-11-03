// A calm box around one group of content on the settings page (issue #71):
// a light border, rounded corners and some padding, so each section reads
// as one group. Uses only @forge/react; the xcss properties are ones UI Kit
// allows on Box (border colour, width, style and radius).
//
// Optional (issue #75, the report page):
//   - `padding`: a space token, for a tighter card (default space.300);
//   - `subdued`: a sunken grey background, for notes that sit at the end of
//     a page ("About this data").

import React from 'react';
import { Box, xcss } from '@forge/react';

const CARD_STYLE = xcss({
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
});

export const Card = ({ children, padding = 'space.300', subdued = false }) => (
  <Box padding={padding} xcss={CARD_STYLE} backgroundColor={subdued ? 'elevation.surface.sunken' : undefined}>
    {children}
  </Box>
);
