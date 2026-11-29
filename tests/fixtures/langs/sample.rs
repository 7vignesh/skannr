use std::fmt;

#[derive(Debug)]
pub struct Point {
    x: i32,
}

pub enum Color {
    Red,
    Green,
}

pub trait Shape {
    fn area(&self) -> f64;
    fn name(&self) -> String {
        String::from("shape")
    }
}

impl Point {
    pub fn new(x: i32) -> Self {
        Point { x }
    }
}

impl fmt::Display for Point {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "{}", self.x)
    }
}

pub fn add(a: i32, b: i32) -> i32 {
    a + b
}

mod inner {
    pub fn helper() -> u8 {
        1
    }
}
