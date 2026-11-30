'use strict';
// One call to the other own module: what it says is which of its code runs.
module.exports = async (input, ctx) => {
  const {output} = await ctx.call('own-callee/calleeService.callee_which', {});
  return {output: {reached: output.which}};
};
